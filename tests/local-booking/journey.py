"""Local-only browser verification. Use a dedicated, migrated synthetic cookie_ci."""
import email
import json
import uuid
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from email.utils import parseaddr
import os
import queue
import re
import secrets
import socket
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit
from aiosmtpd.controller import Controller
from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeout

root = Path(__file__).resolve().parent
repo = root.parents[1]
url = urlsplit(os.environ["TEST_DATABASE_URL"])
assert url.hostname == "127.0.0.1" and url.path == "/cookie_ci"
def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

class Mailbox:
    def __init__(self):
        self.messages = queue.Queue()
    async def handle_DATA(self, server, session, envelope):
        self.messages.put(envelope.content)
        return "250 accepted"

mail = Mailbox()
smtp_port = port()
smtp = Controller(mail, hostname="127.0.0.1", port=smtp_port)
api_port = port()
origin = f"http://127.0.0.1:{api_port}"
with tempfile.TemporaryDirectory() as tmp:
    mta = Path(tmp) / "sendmail"
    mta.write_text(f"""#!/usr/bin/python3
import smtplib, sys
from email import message_from_bytes
msg = message_from_bytes(sys.stdin.buffer.read())
with smtplib.SMTP('127.0.0.1',{smtp_port},timeout=5) as smtp:
    smtp.send_message(msg)
""")
    mta.chmod(0o700)
    env = dict(PATH=os.environ["PATH"], DATABASE_URL=os.environ["TEST_DATABASE_URL"], TEST_DATABASE_URL=os.environ["TEST_DATABASE_URL"], PGPASSWORD=os.environ["PGPASSWORD"], HOST="127.0.0.1", PORT=str(api_port),
               COOKIE_PUBLIC_ORIGIN="https://kuki.example.invalid", COOKIE_EMAIL_AUTH_MODE="enabled",
               COOKIE_AUTH_MAIL_SENDMAIL_PATH=str(mta), COOKIE_AUTH_MAIL_FROM="kuki@example.invalid",
               COOKIE_AUTH_SECURITY_AUDIT_RETENTION_SECONDS="3600", COOKIE_WEB_DIST=str(repo/"apps/web/dist"))
    for name in ["COOKIE_AUTH_EMAIL_FINGERPRINT_SECRET","COOKIE_AUTH_MAIL_ADMISSION_SECRET","COOKIE_AUTH_MAIL_ENCRYPTION_KEY"]:
        env[name] = secrets.token_hex(32)
    env["COOKIE_STAGING_PUBLICATION_MODE"]="enabled"
    env["COOKIE_STAGING_CUSTOMER_BOOKING_MODE"]="enabled"
    env["COOKIE_PUBLIC_BOOKING_MODE"]="enabled"
    env["COOKIE_STAGING_CUSTOMER_CANCEL_CUTOFF_MINUTES"]="60"
    env["COOKIE_STAGING_CUSTOMER_RESCHEDULE_CUTOFF_MINUTES"]="30"
    smtp.start()
    api = subprocess.Popen(["node","dist/apps/api/src/main.js"],cwd=repo,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            if api.poll() is not None:
                raise RuntimeError("API exited during startup")
            try:
                with urllib.request.urlopen(origin+"/health/ready",timeout=1) as res:
                    if res.status == 200: break
            except OSError: time.sleep(.1)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=os.environ["COOKIE_BROWSER_BINARY"],args=["--no-sandbox","--disable-dev-shm-usage"])
            evidence=Path(os.environ["BOOKING_RESULT"]).parent/"screens"
            evidence.mkdir()
            records=[]
            def capture(page,state,focus):
                previous=page.viewport_size
                for width,height in [(375,812),(1366,900)]:
                    page.set_viewport_size({"width":width,"height":height})
                    page.evaluate("document.fonts.ready.then(()=>true)")
                    focus.scroll_into_view_if_needed()
                    assert focus.is_visible()
                    box=focus.bounding_box()
                    assert box and box["x"]>=-1 and box["x"]+box["width"]<=width+1,(state,box)
                    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth+1"),(state,width)
                    file=f"{state}-{width}.png"
                    page.screenshot(path=evidence/file,animations="disabled")
                    records.append(dict(state=state,width=width,height=height,file=file,route=urlsplit(page.url).path))
                page.set_viewport_size(previous)
            def signup(role):
                ctx=browser.new_context(locale="ru-RU",timezone_id="UTC",device_scale_factor=1,color_scheme="light")
                assert not ctx.cookies()
                page=ctx.new_page()
                page.set_default_timeout(12000)
                page.goto(origin)
                def click(label):
                    page.get_by_role("button",name=label,exact=True).click()
                address=secrets.token_hex(10)+"@example.invalid"
                password=secrets.token_urlsafe(32)
                click(role)
                click("Создать учётную запись")
                page.locator("#identity-email").fill(address)
                click("Отправить письмо для регистрации")
                msg=email.message_from_bytes(mail.messages.get(timeout=20))
                assert parseaddr(msg["To"])[1]==address
                payload=msg.get_payload(decode=True).decode()
                target=urlsplit(re.search(r'https://[^\s]+',payload).group())
                assert target.hostname=="kuki.example.invalid" and target.path=="/register" and target.fragment.startswith("token=")
                # Keep the challenge in the fragment; use the local origin for this fixture.
                page.goto(origin+target.path+"#"+target.fragment)
                page.locator("#registration-password").fill(password)
                click("Создать учётную запись")
                page.locator("#identity-email").fill(address)
                page.locator("#identity-password").fill(password)
                click("Войти по email")
                page.get_by_text("Настройте kuki",exact=True).wait_for()
                token=page.evaluate("""async()=> (await (await fetch('/v1/auth/browser-session',{headers:{'X-Kuki-Session':'1'}})).json()).accessToken""")
                assert isinstance(token,str) and token.startswith("is_")
                return page,token

            owner,owner_token=signup("Я представляю бизнес")
            if owner.get_by_role("button",name="Я представляю бизнес",exact=True).is_visible():
                owner.get_by_role("button",name="Я представляю бизнес",exact=True).click()
            owner.locator("#organization-name").fill("Synthetic salon A")
            owner.locator("#location-name").fill("Synthetic A location")
            owner.locator("#identity-time-zone").select_option("UTC")
            with owner.expect_response(lambda r:r.url.endswith("/v1/auth/owner/workspace") and r.request.method=="POST") as response:
                owner.get_by_role("button",name="Создать кабинет бизнеса",exact=True).click()
            assert response.value.status==201
            org=response.value.json()
            tenant,loc=org["tenantId"],org["locationId"]
            seeded=subprocess.run(["node",str(root/"stand.mjs"),tenant,loc],cwd=repo,env=env,capture_output=True,text=True)
            if seeded.returncode != 0: raise RuntimeError("synthetic fixture seed failed: "+seeded.stderr)
            fixture=json.loads(seeded.stdout)
            service_id,staff_id=fixture["serviceId"],fixture["staffId"]
            owner.goto(origin)
            button=owner.get_by_role("button",name="Опубликовать ссылку",exact=True)
            for _ in range(70):
                if button.is_visible():break
                for sel in ['.identity-organization-list button','button:has-text("Я представляю бизнес")','.real-owner-nav button[data-screen=home]']:
                    el=owner.locator(sel).first
                    if el.is_visible():
                        try:
                            el.click(timeout=500)
                            break
                        except PlaywrightTimeout:
                            continue
                owner.wait_for_timeout(150)
            assert button.is_visible()
            owner.context.grant_permissions(["clipboard-read","clipboard-write"],origin=origin)
            button.click()
            link_input=owner.get_by_role("textbox",name="Ссылка для записи",exact=True)
            link_input.wait_for()
            assert link_input.get_attribute("readonly") is not None
            owner.get_by_role("button",name="Скопировать",exact=True).click()
            link=owner.evaluate("navigator.clipboard.readText()")
            assert link==link_input.input_value() and urlsplit(link).path.startswith("/book/")
            publication_id=urlsplit(link).path.rsplit("/",1)[1]
            # Focused ordinary navigation acceptance; no existing negative probes,
            # registration of a customer, or Booking mutation in this test mode.
            if os.environ.get("KUKI_PUBLIC_NAVIGATION_ONLY") == "1":
                print("STAGE public-navigation-clean-context",flush=True)
                ctx=browser.new_context(locale="ru-RU",timezone_id="UTC",device_scale_factor=1,color_scheme="light",viewport={"width":375,"height":812})
                assert not ctx.cookies()
                customer=ctx.new_page()
                customer.set_default_timeout(10000)
                booking_posts=[]
                public_path="/v1/public/booking/"+publication_id
                customer.on("request",lambda req: booking_posts.append(1) if req.method=="POST" and urlsplit(req.url).path==public_path+"/book" else None)
                def check_public():
                    assert customer.url==link
                    customer.get_by_role("heading",name="Synthetic salon A",exact=True).wait_for()
                    customer.get_by_text("Цена: 100 ₽",exact=True).wait_for()
                    offer=customer.get_by_label("Услуга и мастер")
                    assert offer.locator("option:checked").inner_text()=="Synthetic service · Synthetic staff"
                    customer.get_by_label("Дата записи").fill("2090-03-01")
                    with customer.expect_response(lambda res: urlsplit(res.url).path==public_path+"/slots" and res.request.method=="GET") as slots:
                        customer.get_by_role("button",name="Показать время",exact=True).click()
                    assert slots.value.status==200
                    customer.get_by_label("Доступное время").locator('option[value="2090-03-01T09:00:00.000Z"]').wait_for(state="attached")
                    customer.get_by_label("Доступное время").select_option("2090-03-01T09:00:00.000Z")
                    assert customer.get_by_role("button",name="Продолжить ко входу",exact=True).is_enabled()
                    assert customer.evaluate("document.documentElement.scrollWidth <= innerWidth+1")
                customer.goto(link)
                check_public()
                print("CHECK public-direct-catalog-and-slots",flush=True)
                print("STAGE public-navigation-reload",flush=True)
                customer.reload()
                check_public()
                print("CHECK public-reload-catalog-and-slots",flush=True)
                print("STAGE public-navigation-back",flush=True)
                customer.goto(origin)
                customer.get_by_role("button",name="Я представляю бизнес",exact=True).wait_for()
                customer.go_back()
                check_public()
                print("CHECK public-back-catalog-and-slots",flush=True)
                print("STAGE public-navigation-forward",flush=True)
                customer.go_forward()
                assert urlsplit(customer.url).path=="/"
                customer.get_by_role("button",name="Я представляю бизнес",exact=True).wait_for()
                customer.go_back()
                check_public()
                print("CHECK public-forward-and-return",flush=True)
                assert not booking_posts, "Navigation and slot selection must not create a booking"
                print("PASS #222 ordinary public navigation and fresh slots; no booking POST",flush=True)
                ctx.close()
                browser.close()
                raise SystemExit(0)
            # Two independent, ordinary customers hold the same reviewed slot.
            # Confirm the first before the second to make the stale review
            # deterministic. No request rewriting, interception or fixture booking.
            lifecycle_only = os.environ.get("KUKI_PUBLIC_LIFECYCLE_ONLY") == "1"
            if os.environ.get("KUKI_PUBLIC_SLOT_CONFLICT_ONLY") == "1" or lifecycle_only:
                public_path="/v1/public/booking/"+publication_id
                initial="2090-03-01T09:00:00.000Z"
                alternative="2090-03-01T09:30:00.000Z"
                posts=[]
                def ready_customer(label):
                    context=browser.new_context(locale="ru-RU",timezone_id="UTC",device_scale_factor=1,color_scheme="light",viewport={"width":375,"height":812})
                    assert not context.cookies()
                    page=context.new_page()
                    page.set_default_timeout(12000)
                    page.on("request",lambda req: posts.append(label) if req.method=="POST" and urlsplit(req.url).path==public_path+"/book" else None)
                    def click(text):
                        page.get_by_role("button",name=text,exact=True).click()
                    page.goto(link)
                    page.get_by_role("heading",name="Synthetic salon A",exact=True).wait_for()
                    page.get_by_text("Цена: 100 ₽",exact=True).wait_for()
                    page.get_by_label("Дата записи").fill("2090-03-01")
                    click("Показать время")
                    page.get_by_label("Доступное время").select_option(initial)
                    click("Продолжить ко входу")
                    address=secrets.token_hex(10)+"@example.invalid"
                    password=secrets.token_urlsafe(32)
                    click("Создать учётную запись")
                    page.locator("#identity-email").fill(address)
                    click("Отправить письмо для регистрации")
                    msg=email.message_from_bytes(mail.messages.get(timeout=20))
                    assert parseaddr(msg["To"])[1]==address
                    target=urlsplit(re.search(r'https://[^\s]+',msg.get_payload(decode=True).decode()).group())
                    assert target.hostname=="kuki.example.invalid" and target.path=="/register" and target.fragment.startswith("token=")
                    page.goto(origin+target.path+"#"+target.fragment)
                    page.locator("#registration-password").fill(password)
                    click("Создать учётную запись")
                    page.locator("#identity-email").fill(address)
                    page.locator("#identity-password").fill(password)
                    click("Войти по email")
                    page.get_by_role("checkbox").check()
                    click("Продолжить как клиент")
                    page.get_by_role("heading",name="Подтверждение записи",exact=True).wait_for()
                    assert page.locator("time").get_attribute("datetime")==initial
                    assert page.get_by_role("button",name="Подтвердить запись",exact=True).is_enabled()
                    return context,page
                if lifecycle_only:
                    # Same ordinary signup and public confirmation as the verified
                    # conflict journey, but a single customer follows their own ID.
                    print("STAGE public-lifecycle-baseline",flush=True)
                    observer=browser.new_context(locale="ru-RU",timezone_id="UTC",device_scale_factor=1,color_scheme="light",viewport={"width":375,"height":812})
                    availability=observer.new_page()
                    availability.set_default_timeout(12000)
                    observer_posts=[]
                    availability.on("request",lambda req: observer_posts.append(1) if req.method=="POST" and urlsplit(req.url).path==public_path+"/book" else None)
                    def public_slots():
                        availability.goto(link)
                        availability.get_by_role("heading",name="Synthetic salon A",exact=True).wait_for()
                        availability.get_by_text("Цена: 100 ₽",exact=True).wait_for()
                        assert availability.get_by_label("Услуга и мастер").locator("option:checked").inner_text()=="Synthetic service · Synthetic staff"
                        availability.get_by_label("Дата записи").fill("2090-03-01")
                        with availability.expect_response(lambda res: urlsplit(res.url).path==public_path+"/slots" and res.request.method=="GET") as result:
                            availability.get_by_role("button",name="Показать время",exact=True).click()
                        assert result.value.status==200
                        actual={slot["startAt"] for slot in result.value.json()}
                        choices=availability.get_by_label("Доступное время")
                        choices.wait_for()
                        rendered=set(choices.locator("option").evaluate_all("(items)=>items.map(item=>item.value).filter(Boolean)"))
                        assert rendered==actual
                        return actual
                    baseline=public_slots()
                    assert {initial,alternative}.issubset(baseline)
                    def database_rows():
                        # Read-only check against the disposable loopback DB.
                        result=subprocess.run(["node","--input-type=module","-e", """
import pg from 'pg';
const pool = new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
try {
  const result = await pool.query("SELECT id::text,tenant_id::text,customer_id::text,service_id::text,staff_id::text,location_id::text,start_at,status,price_kopecks_snapshot::text AS price FROM cookie_booking.bookings ORDER BY id");
  console.log(JSON.stringify(result.rows));
} finally { await pool.end(); }
"""],cwd=repo,env=env,capture_output=True,text=True,check=True)
                        return json.loads(result.stdout)
                    assert database_rows()==[]
                    print("STAGE public-lifecycle-create",flush=True)
                    ctx,customer=ready_customer("lifecycle")
                    with customer.expect_response(lambda res: urlsplit(res.url).path==public_path+"/book" and res.request.method=="POST") as created:
                        customer.get_by_role("button",name="Подтвердить запись",exact=True).click()
                    assert created.value.status==201
                    receipt=created.value.json()
                    booking=receipt["bookingId"]
                    assert str(uuid.UUID(booking))==booking and receipt["status"]=="Confirmed" and receipt["priceKopecks"]=="10000"
                    customer.get_by_role("heading",name="Запись подтверждена",exact=True).wait_for()
                    customer.get_by_text(booking,exact=True).wait_for()
                    rows=database_rows()
                    assert len(rows)==1
                    original=rows[0]
                    assert original["id"]==booking and original["tenant_id"]==tenant and original["service_id"]==service_id and original["staff_id"]==staff_id and original["location_id"]==loc and original["start_at"]==initial and original["status"]=="Confirmed" and original["price"]=="10000" and original["customer_id"]
                    after_create=public_slots()
                    assert initial not in after_create and alternative in after_create and after_create.issubset(baseline)
                    print("CHECK lifecycle-public-create-and-occupied-original",flush=True)
                    print("STAGE public-lifecycle-history",flush=True)
                    customer.get_by_role("link",name="Мои записи",exact=True).click()
                    customer.locator('.identity-organization-list button, .customer-history li').first.wait_for()
                    chooser=customer.locator('.identity-organization-list button')
                    if chooser.count(): chooser.first.click()
                    record=customer.locator('.customer-history li[data-booking-id="'+booking+'"]')
                    def check_history(start,status):
                        record.wait_for()
                        assert record.count()==1
                        record.get_by_text(status,exact=True).wait_for()
                        record.locator('time[datetime="'+start+'"]').wait_for()
                        assert booking in record.locator('.history-id').inner_text()
                    check_history(initial,"Подтверждена")
                    # Keep the independent owner calendar open across both mutations.
                    owner.goto(origin+"/calendar")
                    calendar=owner.locator('.owner-calendar')
                    if not calendar.is_visible():
                        owner.get_by_role("button",name="Я представляю бизнес",exact=True).click()
                        owner.get_by_role("button",name=re.compile("Synthetic salon A")).first.click()
                    calendar.wait_for()
                    calendar.locator('.calendar-toolbar select').select_option(loc)
                    calendar.locator('.calendar-toolbar input[type=date]').fill("2090-03-01")
                    calendar.locator('.calendar-toolbar input[type=date]').dispatch_event("change")
                    owner_card=calendar.locator('.owner-calendar-groups .owner-booking-detail[data-booking-id="'+booking+'"]')
                    def check_calendar(time,status,refresh=False):
                        if refresh:
                            with owner.expect_response(lambda res: urlsplit(res.url).path=="/v1/organizations/"+tenant+"/owner-calendar" and res.request.method=="GET") as result:
                                owner.get_by_role("button",name="Обновить",exact=True).click()
                            assert result.value.status==200
                        owner_card.wait_for()
                        assert owner_card.count()==1
                        owner_card.get_by_text(status,exact=True).wait_for()
                        owner_card.locator('.day-visit-interval').filter(has_text=re.compile(time+r"\s+—")).wait_for()
                    check_calendar("09:00","Подтверждена")
                    print("CHECK lifecycle-same-id-in-history-and-owner-calendar",flush=True)
                    mutation_paths=[]
                    move_path="/v1/organizations/"+tenant+"/staging-customer-reschedule/"+booking
                    cancel_path="/v1/organizations/"+tenant+"/staging-customer-cancellation/"+booking
                    customer.on("request",lambda req: mutation_paths.append(urlsplit(req.url).path) if req.method=="POST" and ("/staging-customer-reschedule/" in urlsplit(req.url).path or "/staging-customer-cancellation/" in urlsplit(req.url).path or urlsplit(req.url).path.endswith("/staging-customer-bookings")) else None)
                    def open_record():
                        trigger=record.locator('button[aria-expanded]')
                        trigger.wait_for()
                        if trigger.get_attribute("aria-expanded")=="false": trigger.click()
                        record.locator('.history-detail:not([hidden])').wait_for()
                    print("STAGE public-lifecycle-move",flush=True)
                    open_record()
                    with customer.expect_response(lambda res: urlsplit(res.url).path==move_path+"/slots" and res.request.method=="GET") as available_move:
                        record.get_by_role("button",name="Перенести запись",exact=True).click()
                    assert available_move.value.status==200
                    assert record.locator('input[type=date]').input_value()=="2090-03-01"
                    record.locator('select').select_option(alternative)
                    record.get_by_role("button",name="Проверить новое время",exact=True).click()
                    assert mutation_paths==[] and database_rows()==[original]
                    with customer.expect_response(lambda res: urlsplit(res.url).path==move_path and res.request.method=="POST") as moved:
                        record.get_by_role("button",name="Подтвердить перенос",exact=True).click()
                    assert moved.value.status==200 and moved.value.request.post_data_json=={"newStartAt":alternative}
                    customer.get_by_text(re.compile("^Перенос подтверждён сервером")).wait_for()
                    check_history(alternative,"Подтверждена")
                    expected_moved=dict(original,start_at=alternative)
                    assert database_rows()==[expected_moved]
                    after_move=public_slots()
                    assert initial in after_move and alternative not in after_move and after_move.issubset(baseline)
                    check_calendar("09:30","Подтверждена",refresh=True)
                    assert mutation_paths==[move_path]
                    print("CHECK lifecycle-move-same-id-and-public-slot-swap",flush=True)
                    print("STAGE public-lifecycle-cancel",flush=True)
                    open_record()
                    record.get_by_role("button",name="Отменить запись",exact=True).click()
                    assert mutation_paths==[move_path] and database_rows()==[expected_moved]
                    with customer.expect_response(lambda res: urlsplit(res.url).path==cancel_path and res.request.method=="POST") as cancelled:
                        record.get_by_role("button",name="Подтвердить отмену",exact=True).click()
                    assert cancelled.value.status==200
                    customer.get_by_text(re.compile("^Запись отменена сервером")).wait_for()
                    check_history(alternative,"Отменена клиентом")
                    assert database_rows()==[dict(expected_moved,status="CancelledByClient")]
                    assert public_slots()==baseline
                    check_calendar("09:30","Отменена клиентом",refresh=True)
                    assert posts==["lifecycle"] and mutation_paths==[move_path,cancel_path] and observer_posts==[]
                    print("CHECK lifecycle-cancel-same-id-calendar-and-public-slots-restored",flush=True)
                    print("PASS #222 public UI create-history-move-cancel with one durable cancelled Booking",flush=True)
                    observer.close()
                    ctx.close()
                    browser.close()
                    raise SystemExit(0)
                print("STAGE public-conflict-first-review",flush=True)
                ctx1,first=ready_customer("first")
                print("STAGE public-conflict-second-review",flush=True)
                ctx2,second=ready_customer("second")
                assert first.locator("time").get_attribute("datetime")==initial
                assert second.locator("time").get_attribute("datetime")==initial
                assert posts==[]
                print("CHECK two-independent-reviewed-same-slot",flush=True)
                print("STAGE public-conflict-first-confirm",flush=True)
                with first.expect_response(lambda res: urlsplit(res.url).path==public_path+"/book" and res.request.method=="POST") as winner:
                    first.get_by_role("button",name="Подтвердить запись",exact=True).click()
                assert winner.value.status==201
                receipt=winner.value.json()
                assert receipt["status"]=="Confirmed" and receipt["priceKopecks"]=="10000"
                booking=receipt["bookingId"]
                assert str(uuid.UUID(booking))==booking
                first.get_by_role("heading",name="Запись подтверждена",exact=True).wait_for()
                first.get_by_text(booking,exact=True).wait_for()
                print("CHECK first-client-confirmed-201",flush=True)
                print("STAGE public-conflict-second-confirm",flush=True)
                with second.expect_response(lambda res: urlsplit(res.url).path==public_path+"/slots" and res.request.method=="GET") as refreshed:
                    with second.expect_response(lambda res: urlsplit(res.url).path==public_path+"/book" and res.request.method=="POST") as conflict:
                        second.get_by_role("button",name="Подтвердить запись",exact=True).click()
                assert conflict.value.status==409
                assert refreshed.value.status==200
                second.get_by_text("Доступность изменилась. Проверьте время.",exact=True).wait_for()
                choices=second.get_by_label("Доступное время")
                choices.locator('option[value="'+alternative+'"]').wait_for(state="attached")
                assert choices.locator('option[value="'+initial+'"]').count()==0
                assert choices.input_value()==""
                assert second.get_by_role("heading",name="Запись подтверждена",exact=True).count()==0
                assert second.get_by_role("button",name="Проверить выбор",exact=True).is_disabled()
                print("CHECK second-client-409-fresh-slots",flush=True)
                print("STAGE public-conflict-select-alternative",flush=True)
                choices.select_option(alternative)
                with second.expect_response(lambda res: urlsplit(res.url).path==public_path+"/slots" and res.request.method=="GET") as alternative_read:
                    second.get_by_role("button",name="Проверить выбор",exact=True).click()
                assert alternative_read.value.status==200
                second.get_by_role("heading",name="Подтверждение записи",exact=True).wait_for()
                assert second.locator("time").get_attribute("datetime")==alternative
                assert second.get_by_role("button",name="Подтвердить запись",exact=True).is_enabled()
                assert posts==["first","second"],"Only the two explicit confirmations may send Booking POST"
                print("CHECK second-client-alternative-review-no-post",flush=True)
                Path(os.environ["BOOKING_RESULT"]).write_text(booking+"\n")
                print("PASS #222 public slot conflict and ordinary UI recovery",flush=True)
                ctx1.close()
                ctx2.close()
                browser.close()
                raise SystemExit(0)
            owner_token_response=urllib.request.Request(origin+"/v1/organizations/"+tenant+"/booking-link",method="GET",headers={"Authorization":"Bearer "+owner_token})
            with urllib.request.urlopen(owner_token_response) as response: assert response.status==200
            def api_json(path,token,method="GET",body=None,key=None):
                headers={"Authorization":"Bearer "+token}
                if body is not None: headers["Content-Type"]="application/json"
                if key: headers["Idempotency-Key"]=key
                request=urllib.request.Request(origin+path,method=method,headers=headers,data=None if body is None else json.dumps(body).encode())
                try:
                    with urllib.request.urlopen(request,timeout=12) as response:return response.status,json.load(response)
                except HTTPError as error:return error.code,json.load(error)
            unknown_id=str(uuid.uuid4())
            assert api_json("/v1/public/booking/"+unknown_id,"")[0]==404
            unknown_context=browser.new_context(locale="ru-RU",timezone_id="UTC",device_scale_factor=1,color_scheme="light")
            unknown_page=unknown_context.new_page()
            unknown_page.goto(origin+"/book/"+unknown_id)
            unknown_page.get_by_text("Запись недоступна.",exact=True).wait_for()
            unknown_context.close()
            print("PASS ordinary owner UI published and copied the persistent link",flush=True)
            ctx=browser.new_context(locale="ru-RU",timezone_id="UTC",device_scale_factor=1,color_scheme="light")
            assert not ctx.cookies()
            customer=ctx.new_page()
            customer.set_default_timeout(10000)
            customer.goto(link)
            customer.get_by_text("Цена: 100 ₽").wait_for()
            customer.get_by_label("Дата записи").fill("2090-03-01")
            customer.get_by_role("button",name="Показать время").click()
            customer.get_by_label("Доступное время").select_option("2090-03-01T09:00:00.000Z")
            click=lambda label:customer.get_by_role("button",name=label,exact=True).click()
            click("Продолжить ко входу")
            subprocess.run(["node",str(root/"fixture-update.mjs")],cwd=repo,env=dict(env,SERVICE_ID=service_id),check=True)
            address=secrets.token_hex(10)+"@example.invalid"
            password=secrets.token_urlsafe(32)
            click("Создать учётную запись")
            customer.locator("#identity-email").fill(address)
            click("Отправить письмо для регистрации")
            msg=email.message_from_bytes(mail.messages.get(timeout=20))
            assert parseaddr(msg["To"])[1]==address
            target=urlsplit(re.search(r'https://[^\s]+',msg.get_payload(decode=True).decode()).group())
            assert target.hostname=="kuki.example.invalid" and target.path=="/register" and target.fragment.startswith("token=")
            customer.goto(origin+target.path+"#"+target.fragment)
            customer.locator("#registration-password").fill(password)
            click("Создать учётную запись")
            customer.locator("#identity-email").fill(address)
            customer.locator("#identity-password").fill(password)
            click("Войти по email")
            customer.get_by_role("checkbox").wait_for()
            customer_token=customer.evaluate("""async()=> (await (await fetch('/v1/auth/browser-session',{headers:{'X-Kuki-Session':'1'}})).json()).accessToken""")
            assert isinstance(customer_token,str) and customer_token.startswith("is_")
            customer.get_by_role("checkbox").check()
            click("Продолжить как клиент")
            customer.get_by_role("heading",name="Подтверждение записи").wait_for()
            customer.get_by_text("Цена: 120 ₽").wait_for()
            with customer.expect_response(lambda r:r.url.endswith("/book") and r.request.method=="POST") as result:
                click("Подтвердить запись")
            assert result.value.status==201
            receipt=result.value.json()
            booking=receipt["bookingId"]
            assert receipt["status"]=="Confirmed" and receipt["priceKopecks"]=="12000"
            wrong_owner_status,_=api_json("/v1/organizations/"+tenant+"/booking-link",customer_token,"POST",{},str(uuid.uuid4()))
            assert wrong_owner_status==403
            keys=[str(uuid.uuid4()),str(uuid.uuid4())]
            def concurrent_publish(key):
                return api_json("/v1/organizations/"+tenant+"/booking-link",owner_token,"POST",{},key)
            with ThreadPoolExecutor(max_workers=2) as executor:
                published=list(executor.map(concurrent_publish,keys))
            assert all(status in (200,201) for status,_ in published),[(status,data.get("error")) for status,data in published]
            assert all(data["publication"]["id"]==publication_id for _,data in published)
            replay=concurrent_publish(keys[0])
            assert replay[1]["publication"]["id"]==publication_id

            customer.get_by_text(booking,exact=True).wait_for()
            capture(customer,"customer-receipt",customer.get_by_text(booking,exact=True))
            customer.get_by_role("link",name="Мои записи").click()
            customer.locator('.identity-organization-list button, .customer-history li').first.wait_for()
            chooser=customer.locator('.identity-organization-list button')
            if chooser.count(): chooser.first.click()
            record=customer.locator('.customer-history li[data-booking-id="'+booking+'"]')
            record.wait_for(state="attached")
            assert booking in record.locator('.history-id').text_content()
            owner.goto(origin)
            revoke_button=owner.get_by_role("button",name="Отозвать ссылку",exact=True)
            for _ in range(70):
                if revoke_button.is_visible():break
                for sel in ['.identity-organization-list button','button:has-text("Я представляю бизнес")','.real-owner-nav button[data-screen=home]']:
                    el=owner.locator(sel).first
                    if el.is_visible():
                        try:
                            el.click(timeout=500)
                            break
                        except PlaywrightTimeout:
                            continue
                owner.wait_for_timeout(150)
            revoke_button.wait_for()
            race_key=str(uuid.uuid4())
            def race_booking():
                return api_json("/v1/public/booking/"+publication_id+"/book",customer_token,"POST",{"serviceId":service_id,"staffId":staff_id,"startAt":"2090-03-01T09:30:00.000Z"},race_key)
            with ThreadPoolExecutor(max_workers=1) as executor:
                race=executor.submit(race_booking)
                revoke_button.click()
                race_result=race.result(timeout=15)
            assert race_result[0] in (201,404),race_result
            race_booking_id=race_result[1].get("bookingId") if race_result[0]==201 else None
            owner.get_by_text("Ссылка отозвана. Старый адрес больше не работает.",exact=True).wait_for()
            old_status,_=api_json("/v1/public/booking/"+publication_id,owner_token)
            assert old_status==404
            republish=owner.get_by_role("button",name="Опубликовать ссылку",exact=True)
            republish.click()
            copy_reissued=owner.get_by_role("button",name="Скопировать",exact=True)
            copy_reissued.wait_for()
            copy_reissued.click()
            new_link=owner.evaluate("navigator.clipboard.readText()")
            new_publication_id=urlsplit(new_link).path.rsplit("/",1)[1]
            assert new_publication_id != publication_id
            new_status,_=api_json("/v1/public/booking/"+new_publication_id,owner_token)
            assert new_status==200
            customer.goto(link)
            customer.get_by_text("Запись недоступна.",exact=True).wait_for()
            saved=api_json("/v1/organizations/"+tenant+"/staging-customer-history",customer_token)
            assert saved[0]==200 and {booking, *([race_booking_id] if race_booking_id else [])}.issubset({item["bookingId"] for item in saved[1]["bookings"]})
            owner.goto(origin+"/calendar")
            calendar=owner.locator('.owner-calendar')
            if not calendar.is_visible():
                owner.get_by_role("button",name="Я представляю бизнес",exact=True).click()
                owner.get_by_role("button",name=re.compile("Synthetic salon A")).first.click()
            calendar.wait_for()
            calendar.locator('select').first.select_option(loc)
            calendar.locator('input[type=date]').fill("2090-03-01")
            calendar.locator('input[type=date]').dispatch_event("change")
            owner_card=calendar.locator('.owner-booking-detail[data-booking-id="'+booking+'"]')
            owner_card.wait_for(state="attached")
            owner_card.get_by_role("button",name="Подробнее",exact=True).click()
            owner_card.locator("dl").wait_for()
            assert "09:00" in owner_card.locator("dl").inner_text()
            if race_booking_id:
                race_card=calendar.locator('.owner-booking-detail[data-booking-id="'+race_booking_id+'"]')
                race_card.wait_for(state="attached")
                race_card.get_by_role("button",name="Подробнее",exact=True).click()
                race_card.locator("dl").wait_for()
                assert "09:30" in race_card.locator("dl").inner_text()
            Path(os.environ["BOOKING_RESULT"]).write_text(booking+"\n"+(race_booking_id or ""))
            print("PASS owner revoke/reissue generated new link; old link denied; existing booking remains in client history and owner calendar",flush=True)
            manifest=dict(sha=subprocess.check_output(["git","rev-parse","HEAD"],cwd=repo,text=True).strip(),
                          browser=browser.version,locale="ru-RU",timezone="UTC",dpr=1,visualAcceptance="NOT RUN",records=records)
            (evidence/"manifest.json").write_text(json.dumps(manifest,indent=2))
            print("Diagnostic screenshots",len(records),evidence,flush=True)
            browser.close()
    finally:
        api.terminate()
        api.wait(timeout=8)
        smtp.stop()
