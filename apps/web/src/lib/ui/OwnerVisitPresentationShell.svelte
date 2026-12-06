<script module lang="ts">
  export type VisitShellCloseReason = "button" | "escape" | "backdrop";

  export interface VisitShellControl {
    open: boolean;
    busy: boolean;
    unknown: boolean;
    revoked: boolean;
    onRequestClose: (reason: VisitShellCloseReason) => void;
    getReturnFocus: () => HTMLElement | null;
    getFallbackFocus: () => HTMLElement | null;
  }

  // Native modal semantics; no new booking lifecycle or server authority.
  // The parent owns open and must keep revoked true for this session instance.
  export function controlledVisitDialog(node: HTMLDialogElement, initial: VisitShellControl) {
    let state = initial;
    let opener: HTMLElement | null = null;
    let downOutside = false;

    function focus(target: HTMLElement | null): boolean {
      if (!target?.isConnected || target.matches(":disabled") || target.closest("[hidden],[inert]")) return false;
      target.focus({ preventScroll: true });
      return node.ownerDocument.activeElement === target;
    }

    function closeNative(forced: boolean): void {
      if (!node.open) return;
      node.close();
      if (forced || !focus(opener)) focus(state.getFallbackFocus());
      opener = null;
      downOutside = false;
    }

    function sync(): void {
      if (state.revoked || !state.open) {
        closeNative(state.revoked);
      } else if (!node.open && node.isConnected) {
        const active = node.ownerDocument.activeElement;
        opener = state.getReturnFocus() ?? (active instanceof HTMLElement ? active : null);
        node.showModal();
        node.querySelector<HTMLElement>("[data-visit-shell-title]")?.focus({ preventScroll: true });
      }
    }

    function requestClose(reason: VisitShellCloseReason): void {
      if (state.open && !state.revoked && !state.busy && !state.unknown) state.onRequestClose(reason);
    }

    function cancel(event: Event): void {
      // Always prevent the browser from mutating the controlled open state.
      event.preventDefault();
      requestClose("escape");
    }

    function keydown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) requestClose("escape");
    }

    function outside(event: MouseEvent): boolean {
      const rect = node.getBoundingClientRect();
      return event.target === node && (event.clientX < rect.left || event.clientX >= rect.right ||
        event.clientY < rect.top || event.clientY >= rect.bottom);
    }

    function pointerDown(event: PointerEvent): void {
      downOutside = event.button === 0 && outside(event);
    }

    function click(event: MouseEvent): void {
      const fromOutside = downOutside;
      downOutside = false;
      if (fromOutside && outside(event)) requestClose("backdrop");
      else if (event.target instanceof Element && event.target.closest("[data-visit-shell-close]")) requestClose("button");
    }

    // Disable native light-dismiss/close requests where supported. Escape
    // remains a controlled keyboard request, including older browsers.
    node.setAttribute("closedby", "none");
    node.addEventListener("keydown", keydown);
    node.addEventListener("cancel", cancel);
    node.addEventListener("pointerdown", pointerDown);
    node.addEventListener("click", click);
    sync();
    return {
      update(next: VisitShellControl) { state = next; sync(); },
      destroy() {
        node.removeEventListener("keydown", keydown);
        node.removeEventListener("cancel", cancel);
        node.removeEventListener("pointerdown", pointerDown);
        node.removeEventListener("click", click);
        closeNative(true);
      },
    };
  }
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import { Button } from "../components/ui/button/index.js";

  let {
    open, busy, unknown, revoked, onRequestClose, getReturnFocus, getFallbackFocus,
    title = "Карточка записи", screen = "detail", children,
  }: VisitShellControl & { title?: string; screen?: "detail" | "reschedule" | "cancel"; children: Snippet } = $props();
  const titleId = $props.id();
</script>

<dialog class="owner-visit-shell" class:reschedule={screen === "reschedule"} class:cancel-confirmation={screen === "cancel"} aria-labelledby={titleId}
  use:controlledVisitDialog={{ open, busy, unknown, revoked, onRequestClose, getReturnFocus, getFallbackFocus }}>
  {#if open && !revoked}
    <header class="owner-visit-shell-header">
      <h2 id={titleId} tabindex="-1" data-visit-shell-title>{title}</h2>
      <Button type="button" variant="ghost" class="owner-visit-shell-close"
        data-visit-shell-close disabled={busy || unknown} aria-label="Закрыть карточку">×</Button>
    </header>
    <div class="owner-visit-shell-body">{@render children()}</div>
  {/if}
</dialog>

<style>
  .owner-visit-shell {
    position: fixed;
    inset: 0 0 0 auto;
    width: min(100%, 460px);
    max-width: 100%;
    height: 100dvh;
    max-height: none;
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: var(--cookie-radius-surface) 0 0 var(--cookie-radius-surface);
    background: var(--popover);
    color: var(--popover-foreground);
    overflow: hidden;
  }
  .owner-visit-shell[open] { display: flex; flex-direction: column; }
  .owner-visit-shell::backdrop { background: rgb(48 36 55 / 40%); }
  .owner-visit-shell-header {
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px; padding: 16px 24px; flex: none;
    border-bottom: 1px solid var(--border);
  }
  .owner-visit-shell-header h2 { font-size: 18px; margin: 0; min-width: 0; overflow-wrap: anywhere; }
  /* RC9.4 distinguishes a drawer title from the booking layout title. */
  .owner-visit-shell:not(.cancel-confirmation) .owner-visit-shell-header h2 {
    font-size: 22px;
    font-weight: 650;
    line-height: 1.25;
    letter-spacing: -0.025em;
  }
  .owner-visit-shell.reschedule .owner-visit-shell-header h2 {
    font-family: var(--cookie-font-editorial);
    font-size: clamp(30px, 3.25vw, 42px);
    font-weight: 400;
    line-height: 1.1;
    letter-spacing: -0.035em;
  }
  @media (max-width: 700px) {
    .owner-visit-shell.reschedule .owner-visit-shell-header h2 { font-size: 30px; }
  }
  .owner-visit-shell-header h2:focus-visible { outline: 2px solid var(--ring); outline-offset: 3px; }
  .owner-visit-shell-header :global(.owner-visit-shell-close) { min-width: 44px; min-height: 44px; font-size: 22px; }
  .owner-visit-shell-body { min-height: 0; min-width: 0; overflow-y: auto; padding: 0 24px 24px; }
  @media (max-width: 700px) {
    .owner-visit-shell {
      inset: auto 0 0 0; width: 100%; height: auto; max-height: calc(100dvh - 24px);
      border-radius: var(--cookie-radius-surface) var(--cookie-radius-surface) 0 0;
    }
    .owner-visit-shell-header { padding: 12px 16px; }
    .owner-visit-shell-body { padding: 0 16px calc(18px + env(safe-area-inset-bottom)); }
  }
  .owner-visit-shell.cancel-confirmation {
    inset: 0; margin: auto; width: min(96%, 490px);
    height: auto; max-height: 92dvh;
    border-radius: var(--cookie-radius-surface);
  }
  @media (max-width: 700px) {
    .owner-visit-shell.cancel-confirmation { width: calc(100% - 20px); }
  }
  .owner-visit-shell.reschedule {
    inset: 12px; margin: auto; width: min(1120px, calc(100vw - 24px));
    height: calc(100dvh - 24px); max-height: calc(100dvh - 24px);
    border-radius: var(--cookie-radius-surface);
  }
  @media (max-width: 700px) {
    .owner-visit-shell.reschedule { inset: 0; width: 100%; height: 100dvh; max-height: 100dvh; border-radius: 0; }
  }
</style>
