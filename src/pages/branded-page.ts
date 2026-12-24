import { escapeHtml } from "../utils.js";

export function renderBrandedPage(
  title: string,
  body: string,
  showLogo = true,
) {
  return `<!DOCTYPE html>
  <html lang="zh-CN">
    <head>
      <meta charset="utf-8">
      <title>${escapeHtml(title)}</title>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="icon" type="image/svg+xml" href="/favicon.svg">
      <style>${brandedPageStyles()}</style>
    </head>
    <body>
      <header class="page-header">
        ${
          showLogo
            ? `<img class="brand-logo brand-logo-light" src="/logo-auth-color.svg" alt="CQUT Auth 统一身份认证服务">
        <img class="brand-logo brand-logo-dark" src="/logo-auth-mono-light.svg" alt="CQUT Auth 统一身份认证服务">`
            : "<strong>CQUT Auth</strong>"
        }
      </header>
      <div class="page-shell"><main class="container">${body}</main></div>
    </body>
  </html>`;
}

function brandedPageStyles(): string {
  return `
        :root {
          color-scheme: light dark;
          --ink: #0b1f33;
          --ink-soft: #526577;
          --paper: #f7fafc;
          --card: #ffffff;
          --line: #d7e2ea;
          --line-strong: #92a8b8;
          --brand-2: #055088;
          --accent: #1967b3;
          --danger: #a43e2e;
          --danger-bg: #faeee9;
          --ok: #1e7a53;
          --ok-bg: #eaf5ec;
          --info: #0b4a72;
          --info-bg: #ecf3f2;
          --sans: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
        }
        * { box-sizing: border-box; }
        html { min-width: 320px; }
        body {
          font-family: var(--sans);
          margin: 0;
          padding: 0;
          min-height: 100vh;
          min-height: 100dvh;
          display: flex;
          flex-direction: column;
          align-items: stretch;
          justify-content: flex-start;
          color: var(--ink);
          background: var(--paper);
          overflow-x: hidden;
        }
        .page-header {
          padding: max(24px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-right)) 24px max(24px, env(safe-area-inset-left));
        }
        .brand-logo {
          display: block;
          width: min(256px, 100%);
          height: auto;
        }
        .brand-logo-dark { display: none; }
        .page-shell {
          flex: 1;
          display: grid;
          place-items: center;
          padding: 32px max(16px, env(safe-area-inset-right)) max(64px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
        }
        .container {
          width: 100%;
          max-width: 400px;
          padding: 32px;
          background: var(--card);
          border: 1px solid var(--line);
          border-radius: 12px;
        }
        h1 {
          margin: 0 0 8px;
          font-family: var(--sans);
          font-size: 1.75rem;
          font-weight: 800;
          line-height: 1.25;
          letter-spacing: 0;
          text-align: left;
          color: var(--ink);
        }
        .hint {
          margin: 0 0 24px;
          color: var(--ink-soft);
          font-size: 0.9375rem;
          line-height: 1.65;
          text-align: left;
        }
        .independence-note {
          margin: 24px 0 0;
          padding-top: 16px;
          border-top: 1px solid var(--line);
          color: var(--ink-soft);
          font-size: 0.8125rem;
          line-height: 1.65;
        }
        form {
          display: grid;
          gap: 16px;
        }
        form + form { margin-top: 16px; }
        .field { display: grid; gap: 8px; }
        .password-control { position: relative; }
        label {
          color: var(--ink);
          font-size: 0.875rem;
          font-weight: 600;
        }
        input {
          width: 100%;
          min-height: 44px;
          padding: 8px 12px;
          font-size: 1rem;
          font-family: var(--sans);
          color: var(--ink);
          background: var(--card);
          border: 1px solid var(--line-strong);
          border-radius: 8px;
          outline: none;
          transition: border-color 150ms ease;
          touch-action: manipulation;
        }
        .password-control input { padding-right: 44px; }
        input::placeholder { color: var(--ink-soft); }
        .container, .field, form { min-width: 0; overflow-wrap: anywhere; }
        @media (prefers-reduced-motion: reduce) {
          :root input, :root button { transition: none; }
          :root button:active { transform: none; }
        }
        input[readonly] {
          background-color: var(--paper);
          color: var(--ink-soft);
          cursor: not-allowed;
        }
        button {
          min-height: 44px;
          padding: 8px 16px;
          font-size: 0.98rem;
          font-weight: 600;
          font-family: var(--sans);
          background: #055088;
          border: 1px solid #055088;
          color: #ffffff;
          border-radius: 8px;
          cursor: pointer;
          letter-spacing: 0;
          transition: background-color 150ms ease, border-color 150ms ease, transform 100ms ease;
          touch-action: manipulation;
        }
        input:focus, button:focus-visible {
          outline: 3px solid var(--accent);
          outline-offset: 2px;
          box-shadow: none;
        }
        button:hover {
          background: #073f6a;
          border-color: #073f6a;
          box-shadow: none;
        }
        button:active { transform: translateY(1px); }
        button[disabled] {
          cursor: wait;
          opacity: 0.6;
          pointer-events: none;
        }
        .secondary {
          background-color: transparent;
          border: 1px solid var(--line-strong);
          color: var(--ink-soft);
        }
        .secondary:hover {
          background-color: rgba(11, 31, 51, 0.05);
          border-color: var(--ink-soft);
          box-shadow: none;
        }
        .error, .success, .pending {
          padding: 12px;
          border-radius: 6px;
          font-size: 0.88rem;
          line-height: 1.65;
          margin: 0 0 1rem;
        }
        form .error, form .success, form .pending { margin-bottom: 0; }
        .error {
          color: var(--danger);
          background-color: var(--danger-bg);
          border: 1px solid currentColor;
          border-left-width: 3px;
        }
        .success {
          color: var(--ok);
          background-color: var(--ok-bg);
          border: 1px solid currentColor;
          border-left-width: 3px;
        }
        .pending {
          display: none;
          color: var(--info);
          background-color: var(--info-bg);
          border: 1px solid currentColor;
          border-left-width: 3px;
        }
        .pending strong {
          display: block;
          margin-bottom: 0.2rem;
          font-weight: 600;
        }
        .login-form[data-submitting="true"] .pending { display: block; }
        .button-loading { display: none; }
        .login-form[data-submitting="true"] .button-label { display: none; }
        .login-form[data-submitting="true"] .button-loading { display: inline; }
        p { line-height: 1.6; }
        ul {
          padding-left: 1.25rem;
          margin: 0 0 1rem;
          color: var(--ink-soft);
          line-height: 1.6;
        }
        li { margin-bottom: 0.4rem; }
        @media (max-width: 480px) {
          .page-header {
            padding: max(16px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) 16px max(16px, env(safe-area-inset-left));
          }
          .brand-logo { width: min(224px, 100%); }
          .page-shell {
            padding: 24px max(16px, env(safe-area-inset-right)) max(48px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
            align-items: start;
          }
          .container { padding: 24px; }
        }
        @media (max-width: 767px) and (orientation: landscape) {
          .page-header { padding-block: 12px; }
          .brand-logo { width: min(192px, 100%); }
          .page-shell { padding-block: 16px max(24px, env(safe-area-inset-bottom)); }
        }
        @media (prefers-color-scheme: dark) {
          :root:not([data-theme="light"]) {
            --ink: #f7fafc;
            --ink-soft: #b7c6d1;
            --paper: #0b1f33;
            --card: #12283d;
            --line: #355069;
            --line-strong: #72899b;
            --brand-2: #9fc1f9;
          --accent: #9fc1f9;
            --danger: #ffb4a6;
            --danger-bg: #3d2325;
            --ok: #8ee2b7;
            --ok-bg: #17392c;
            --info: #9fc1f9;
            --info-bg: #17334c;
          }
          :root:not([data-theme="light"]) .brand-logo-light { display: none; }
          :root:not([data-theme="light"]) .brand-logo-dark { display: block; }
          :root:not([data-theme="light"]) button {
            background: #9fc1f9;
            border-color: #9fc1f9;
            color: #0b1f33;
          }
          :root:not([data-theme="light"]) button:hover {
            background: #b7d1fb;
            border-color: #b7d1fb;
          }
        }
        :root[data-theme="dark"] {
          --ink: #f7fafc;
          --ink-soft: #b7c6d1;
          --paper: #0b1f33;
          --card: #12283d;
          --line: #355069;
          --line-strong: #72899b;
          --brand-2: #9fc1f9;
          --accent: #9fc1f9;
          --danger: #ffb4a6;
          --danger-bg: #3d2325;
          --ok: #8ee2b7;
          --ok-bg: #17392c;
          --info: #9fc1f9;
          --info-bg: #17334c;
        }
        :root[data-theme="dark"] .brand-logo-light { display: none; }
        :root[data-theme="dark"] .brand-logo-dark { display: block; }
        :root[data-theme="dark"] button:not(.secondary) {
          background: #9fc1f9;
          border-color: #9fc1f9;
          color: #0b1f33;
        }
        :root[data-theme="dark"] button:not(.secondary):hover {
          background: #b7d1fb;
          border-color: #b7d1fb;
        }
        :root .password-control > button.password-toggle {
          position: absolute;
          top: 0;
          right: 0;
          min-height: 44px;
          width: 44px;
          padding: 12px;
          background: transparent;
          border: 0;
          border-radius: 0;
          color: var(--brand-2);
          box-shadow: none;
        }
        :root .password-control > button.password-toggle:hover {
          background: transparent;
          color: var(--brand-2);
          box-shadow: none;
        }
        .password-toggle svg {
          display: block;
          width: 18px;
          height: 18px;
          fill: currentColor;
        }
        .password-toggle svg.password-icon-visible { display: none; }
        .password-toggle[aria-pressed="true"] .password-icon-hidden { display: none; }
        .password-toggle[aria-pressed="true"] .password-icon-visible { display: block; }
        .independence-disclaimer {
          display: block;
          margin-top: 4px;
        }`;
}
