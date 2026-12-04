import { randomUUID } from "node:crypto";
import pg from "../../node_modules/pg/lib/index.js";
const pool = new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
const [tenantId,locationId] = process.argv.slice(2);
try {
  const owner = await pool.query("SELECT owner_identity_id::text AS id FROM cookie_tenancy.organizations WHERE id=$1::uuid",[tenantId]);
  if (!owner.rowCount) throw new Error("synthetic organization unavailable");
  await pool.query("UPDATE cookie_tenancy.locations SET time_zone='UTC' WHERE tenant_id=$1::uuid AND id=$2::uuid",[tenantId,locationId]);
  const grantId=randomUUID(), serviceId=randomUUID(), staffId=randomUUID();
  await pool.query("INSERT INTO cookie_entitlement.staging_publication_grants(tenant_id,id,seat_limit,expires_at) VALUES($1::uuid,$2::uuid,10,clock_timestamp()+interval '1 day') ON CONFLICT(tenant_id) DO UPDATE SET revoked_at=NULL,expires_at=EXCLUDED.expires_at",[tenantId,grantId]);
  const grant=await pool.query("SELECT id FROM cookie_entitlement.staging_publication_grants WHERE tenant_id=$1::uuid",[tenantId]);
  await pool.query("INSERT INTO cookie_catalog.services(tenant_id,id,display_name,duration_minutes,base_price_kopecks,active) VALUES($1::uuid,$2::uuid,'Synthetic service',30,10000,true)",[tenantId,serviceId]);
  await pool.query("INSERT INTO cookie_staff.staff_profiles(tenant_id,id,display_name,active,bookable) VALUES($1::uuid,$2::uuid,'Synthetic staff',true,true)",[tenantId,staffId]);
  await pool.query("INSERT INTO cookie_staff.location_assignments(tenant_id,staff_id,location_id,active) VALUES($1::uuid,$2::uuid,$3::uuid,true)",[tenantId,staffId,locationId]);
  await pool.query("INSERT INTO cookie_staff.service_assignments(tenant_id,staff_id,location_id,service_id,active) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,true)",[tenantId,staffId,locationId,serviceId]);
  await pool.query("INSERT INTO cookie_staff.staging_publication_receipts(tenant_id,actor_identity_id,idempotency_key,request_sha256,staff_id,location_id,service_id,grant_id) VALUES($1::uuid,$2::uuid,$3,repeat('0',64),$4::uuid,$5::uuid,$6::uuid,$7::uuid)",[tenantId,owner.rows[0].id,randomUUID(),staffId,locationId,serviceId,grant.rows[0].id]);
  await pool.query("INSERT INTO cookie_scheduling.shift_windows(tenant_id,id,staff_id,location_id,start_at,end_at,active) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,'2090-03-01T09:00Z','2090-03-01T10:00Z',true)",[tenantId,randomUUID(),staffId,locationId]);
  console.log(JSON.stringify({serviceId,staffId}));
} finally { await pool.end(); }
