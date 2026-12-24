import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { StaticConfig } from "../config.js";
import type { OidcInteractionPort, OidcRuntime } from "../oidc/provider.js";
import { renderBrandedPage as renderPage } from "../pages/branded-page.js";
import type { PendingInteractionLogin } from "../persistence/contracts.js";
import type { PersistenceModules } from "../persistence/persistence.js";
import {
  consumeRateLimitChecks,
  RateLimitUnavailableError,
  resetRateLimitKeys,
  type RateLimitService,
} from "../persistence/rate-limit.service.js";
import { resolveTrustedExpressRequestIp } from "../request-ip.js";
import {
  base64Url,
  escapeHtml,
  isValidEmail,
  parseCookies,
  randomId,
  sha256,
  sha256Base64Url,
} from "../utils.js";
import { executeInteractiveLogin } from "./management-login.js";
import { routeParam } from "./management-shared.js";

type CsrfFlow = "login" | "profile" | "consent";
export const CSRF_NONCE_COOKIE_NAME = "op_csrf_nonce";
const LOGIN_GATE_TTL_SECONDS = 30;

const OIDC_SCOPE_LABELS: Readonly<Record<string, string>> = {
  openid: "身份认证",
  profile: "基本资料",
  email: "电子邮箱",
  address: "联系地址",
  phone: "电话号码",
  offline_access: "离线访问",
  student: "学籍信息",
};

type CsrfTokenPayload = {
  uid: string;
  flow: CsrfFlow;
  iat: number;
  exp: number;
  nonce_hash: string;
};

function secureEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

const signCsrf = (encoded: string, secret: string) =>
  base64Url(createHmac("sha256", secret).update(encoded).digest());

function issueCsrfToken(
  res: Response,
  config: StaticConfig,
  uid: string,
  flow: CsrfFlow,
) {
  const nonce = randomId("csrfn");
  res.cookie(CSRF_NONCE_COOKIE_NAME, nonce, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "lax",
    path: "/",
  });
  const iat = Math.floor(Date.now() / 1000);
  const encoded = base64Url(
    Buffer.from(
      JSON.stringify({
        uid,
        flow,
        iat,
        exp: iat + config.csrfTokenTtlSeconds,
        nonce_hash: sha256Base64Url(nonce),
      } satisfies CsrfTokenPayload),
      "utf8",
    ),
  );
  return `${encoded}.${signCsrf(encoded, config.csrfSigningSecret)}`;
}

function validateCsrf(
  req: Request,
  config: StaticConfig,
  uid: string,
  flow: CsrfFlow,
): boolean {
  const segments =
    typeof req.body?.csrf === "string" ? req.body.csrf.split(".") : undefined;
  if (segments?.length !== 2 || !segments[0] || !segments[1]) return false;
  const [encoded, sig] = segments;
  if (!secureEqual(sig, signCsrf(encoded, config.csrfSigningSecret)))
    return false;
  let parsed: Partial<CsrfTokenPayload>;
  try {
    parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as Partial<CsrfTokenPayload>;
  } catch {
    return false;
  }
  const now = Math.floor(Date.now() / 1000);
  if (
    parsed.uid !== uid ||
    parsed.flow !== flow ||
    typeof parsed.iat !== "number" ||
    typeof parsed.exp !== "number" ||
    typeof parsed.nonce_hash !== "string" ||
    parsed.exp < now ||
    parsed.iat > now + 5
  ) {
    return false;
  }
  const nonce = parseCookies(req.headers.cookie)[CSRF_NONCE_COOKIE_NAME];
  return Boolean(
    nonce && secureEqual(parsed.nonce_hash, sha256Base64Url(nonce)),
  );
}

const scriptNonce = (res: Response) =>
  typeof res.locals["cspScriptNonce"] === "string"
    ? res.locals["cspScriptNonce"]
    : "";
const alertTag = (text: string | undefined, kind: "error" | "success") =>
  text
    ? `<p class="${kind}" role="${kind === "error" ? "alert" : "status"}">${escapeHtml(text)}</p>`
    : "";
const hidden = (name: string, value: string) =>
  `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
const inlineScript = (res: Response, code: string) =>
  `<script nonce="${escapeHtml(scriptNonce(res))}">${code}</script>`;
const asStringArray = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string" && !!x)
    : [];
const formatScopes = (v: string) =>
  v
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => (OIDC_SCOPE_LABELS[s] ? `${OIDC_SCOPE_LABELS[s]}（${s}）` : s))
    .join(" · ");

const LOGIN_SCRIPT = `(()=>{const f=document.querySelector("[data-login-form]"),s=document.querySelector("[data-login-submit]"),p=document.querySelector("#login-password"),t=document.querySelector("[data-password-toggle]");if(!f||!s)return;t?.addEventListener("click",()=>{if(!(p instanceof HTMLInputElement))return;const v=p.type==="text";p.type=v?"password":"text";t.setAttribute("aria-label",v?"显示密码":"隐藏密码");t.setAttribute("aria-pressed",String(!v));});let done=false;f.addEventListener("submit",e=>{if(done){e.preventDefault();return;}if(typeof f.checkValidity==="function"&&!f.checkValidity())return;done=true;f.dataset.submitting="true";f.setAttribute("aria-busy","true");s.setAttribute("disabled","disabled");t?.setAttribute("disabled","disabled");for(const x of f.querySelectorAll('input[name="account"], input[name="password"]'))x.setAttribute("readonly","readonly");});})();`;

const CONSENT_SCRIPT = `(()=>{const f=document.querySelector("[data-consent-form]");if(!f)return;let done=false,sel="";for(const s of f.querySelectorAll("[data-consent-submit]"))s.addEventListener("click",()=>{sel=s.value||"";});f.addEventListener("submit",e=>{if(done){e.preventDefault();return;}const sub=e.submitter,act=sub&&"value"in sub?sub.value||sel:sel,inp=f.querySelector("[data-consent-action]");if(inp&&act){inp.setAttribute("name","action");inp.setAttribute("value",act);}done=true;f.dataset.submitting="true";f.setAttribute("aria-busy","true");for(const s of f.querySelectorAll("[data-consent-submit]"))s.setAttribute("disabled","disabled");});})();`;

function loginView(res: Response, uid: string, csrf: string, error?: string) {
  return renderPage(
    "登录",
    `<h1>登录</h1>
    <p class="hint">使用知行理工账号登录。密码仅用于本次认证，不会被保存。</p>
    ${alertTag(error, "error")}
    <form class="login-form" method="post" action="/interaction/${encodeURIComponent(uid)}/login" data-login-form>
      ${hidden("csrf", csrf)}
      <div class="field"><label for="login-account">账号</label><input id="login-account" type="text" name="account" placeholder="学号或工号" autocomplete="username" required></div>
      <div class="field"><label for="login-password">密码</label><div class="password-control"><input id="login-password" type="password" name="password" autocomplete="current-password" required><button class="password-toggle" type="button" data-password-toggle aria-controls="login-password" aria-label="显示密码" aria-pressed="false"><svg class="password-icon-hidden" viewBox="64 64 896 896" aria-hidden="true" focusable="false"><path d="M942.2 486.2Q889.47 375.11 816.7 305l-50.88 50.88C807.31 395.53 843.45 447.4 874.7 512 791.5 684.2 673.4 766 512 766q-72.67 0-133.87-22.38L323 798.75Q408 838 512 838q288.3 0 430.2-300.3a60.29 60.29 0 000-51.5zm-63.57-320.64L836 122.88a8 8 0 00-11.32 0L715.31 232.2Q624.86 186 512 186q-288.3 0-430.2 300.3a60.3 60.3 0 000 51.5q56.69 119.4 136.5 191.41L112.48 835a8 8 0 000 11.31L155.17 889a8 8 0 0011.31 0l712.15-712.12a8 8 0 000-11.32zM149.3 512C232.6 339.8 350.7 258 512 258c54.54 0 104.13 9.36 149.12 28.39l-70.3 70.3a176 176 0 00-238.13 238.13l-83.42 83.42C223.1 637.49 183.3 582.28 149.3 512zm246.7 0a112.11 112.11 0 01146.2-106.69L401.31 546.2A112 112 0 01396 512z"/><path d="M508 624c-3.46 0-6.87-.16-10.25-.47l-52.82 52.82a176.09 176.09 0 00227.42-227.42l-52.82 52.82c.31 3.38.47 6.79.47 10.25a111.94 111.94 0 01-112 112z"/></svg><svg class="password-icon-visible" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M2 12Q12 -4 22 12Q12 28 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button></div></div>
      <p class="pending" role="status" aria-live="polite"><strong>正在登录</strong>正在连接学校统一身份认证，请稍候。</p>
      <button type="submit" data-login-submit><span class="button-label">登录</span><span class="button-loading">正在登录…</span></button>
    </form>
    <p class="independence-note">本服务由 CQUT-OpenProject 提供<span class="independence-disclaimer">本项目由学生和开源社区维护，不代表学校或其他机构。</span></p>
    ${inlineScript(res, LOGIN_SCRIPT)}`,
  );
}

function profileEmailView(
  uid: string,
  csrf: string,
  opts: {
    email?: string | undefined;
    error?: string | undefined;
    notice?: string | undefined;
    verificationEnabled: boolean;
  },
) {
  const hint = opts.verificationEnabled
    ? "请输入您的邮箱地址，系统会发送验证码进行校验。"
    : "请输入您的邮箱地址，系统会以“未验证”状态保存。";
  return renderPage(
    "补充邮箱",
    `<h1>补充邮箱</h1><p class="hint">${escapeHtml(hint)}</p>${alertTag(opts.notice, "success")}${alertTag(opts.error, "error")}
    <form method="post" action="/interaction/${encodeURIComponent(uid)}/profile">
      ${hidden("csrf", csrf)}${opts.verificationEnabled ? hidden("action", "send_code") : ""}
      <div class="field"><label for="profile-email">邮箱地址</label><input id="profile-email" type="email" name="email" value="${escapeHtml(opts.email ?? "")}" autocomplete="email" required></div>
      <button type="submit">${opts.verificationEnabled ? "发送验证码" : "继续"}</button>
    </form>`,
  );
}

function profileVerifyCodeView(
  res: Response,
  uid: string,
  csrf: string,
  opts: {
    email: string;
    error?: string | undefined;
    notice?: string | undefined;
    resendCooldownSeconds?: number | undefined;
  },
) {
  const cooldown = opts.resendCooldownSeconds ?? 0;
  const actionUrl = `/interaction/${encodeURIComponent(uid)}/profile`;
  const cooldownScript =
    cooldown > 0
      ? inlineScript(
          res,
          `const r=document.getElementById("resend-code"),h=document.getElementById("resend-status"),d=Date.now()+${cooldown}*1000;function u(){const s=Math.ceil((d-Date.now())/1000);if(s>0){r.textContent="重新发送验证码（"+s+" 秒）";setTimeout(u,1000);return;}r.disabled=false;r.textContent="重新发送验证码";h.textContent="未收到验证码？可重新发送。";}h.textContent="未收到验证码？倒计时结束后可重新发送。";u();`,
        )
      : "";
  return renderPage(
    "验证邮箱",
    `<h1>验证邮箱</h1>
    <p class="hint">验证码已发送到 <strong>${escapeHtml(opts.email)}</strong>，请输入 6 位数字验证码。</p>
    ${alertTag(opts.notice, "success")}${alertTag(opts.error, "error")}
    ${cooldown > 0 ? `<p class="hint" id="resend-status" role="status">${cooldown} 秒后可重新发送验证码。</p>` : '<p class="hint">未收到验证码？可重新发送。</p>'}
    <form method="post" action="${actionUrl}">${hidden("csrf", csrf)}${hidden("action", "verify_code")}<div class="field"><label for="profile-code">邮箱验证码</label><input id="profile-code" type="text" name="code" maxlength="6" autocomplete="one-time-code" inputmode="numeric" pattern="\\d{6}" required></div><button type="submit">验证并继续</button></form>
    <form method="post" action="${actionUrl}">${hidden("csrf", csrf)}${hidden("action", "send_code")}${hidden("email", opts.email)}<button id="resend-code" type="submit" class="secondary"${cooldown > 0 ? " disabled" : ""}>重新发送验证码</button></form>
    ${cooldownScript}`,
  );
}

function consentView(
  res: Response,
  uid: string,
  csrf: string,
  details: any,
  error?: string,
  clientDisplayName?: string,
) {
  const clientId =
    typeof details?.params?.client_id === "string"
      ? details.params.client_id
      : "未知客户端";
  const clientName = clientDisplayName?.trim() || clientId;
  const requestedScope =
    typeof details?.params?.scope === "string" ? details.params.scope : "";
  const formattedRequested = formatScopes(requestedScope);
  const missingScopes = asStringArray(
    details?.prompt?.details?.missingOIDCScope,
  );
  const formattedMissing = formatScopes(missingScopes.join(" "));
  const missingClaims = asStringArray(
    details?.prompt?.details?.missingOIDCClaims,
  );
  const missingResources = Object.entries(
    details?.prompt?.details?.missingResourceScopes ?? {},
  )
    .map(([indicator, scopes]) => ({
      indicator,
      scopes: asStringArray(scopes),
    }))
    .filter((entry) => entry.scopes.length > 0);
  const sections: string[] = [];
  if (missingScopes.length > 0 && formattedMissing !== formattedRequested) {
    sections.push(
      `<p><strong>新增权限：</strong>${escapeHtml(formattedMissing)}</p>`,
    );
  }
  if (missingClaims.length > 0) {
    sections.push(
      `<p><strong>申请的身份信息：</strong>${escapeHtml(missingClaims.join(", "))}</p>`,
    );
  }
  if (missingResources.length > 0) {
    sections.push(
      `<p><strong>资源范围：</strong></p><ul>${missingResources.map((e) => `<li>${escapeHtml(e.indicator)}: ${escapeHtml(e.scopes.join(" "))}</li>`).join("")}</ul>`,
    );
  }
  if (sections.length === 0 && missingScopes.length === 0) {
    sections.push('<p class="hint">没有额外申请的权限。</p>');
  }
  return renderPage(
    "确认授权",
    `<h1>确认授权</h1>
    <p class="hint">客户端 <strong>${escapeHtml(clientName)}</strong> 正在请求访问权限。</p>
    ${requestedScope ? `<p class="hint"><strong>请求范围：</strong>${escapeHtml(formattedRequested)}</p>` : ""}
    ${alertTag(error, "error")}${sections.join("")}
    <form class="login-form" method="post" action="/interaction/${encodeURIComponent(uid)}/consent" data-consent-form>
      ${hidden("csrf", csrf)}<input type="hidden" value="" data-consent-action>
      <p class="pending" role="status" aria-live="polite"><strong>正在处理</strong>正在完成授权请求，请稍候。</p>
      <button type="submit" name="action" value="approve" data-consent-submit><span class="button-label">允许访问</span><span class="button-loading">正在处理…</span></button>
      <button type="submit" name="action" value="deny" class="secondary" data-consent-submit>拒绝访问</button>
    </form>
    ${inlineScript(res, CONSENT_SCRIPT)}`,
  );
}

const hashEmailCode = (
  config: StaticConfig,
  uid: string,
  email: string,
  code: string,
) =>
  createHmac("sha256", config.csrfSigningSecret)
    .update(`${uid}:${email}:${code}`)
    .digest("hex");

function emailVerifyChecks(
  config: StaticConfig,
  subjectId: string,
  email: string,
  ip: string,
) {
  const at = email.lastIndexOf("@");
  const domain = at >= 0 ? email.slice(at + 1) : "";
  return (
    [
      [
        `subject:${subjectId}`,
        config.emailVerifyRateLimitSubjectMax,
        config.emailVerifyRateLimitSubjectWindowSeconds,
      ],
      [
        `email:${sha256(email)}`,
        config.emailVerifyRateLimitEmailMax,
        config.emailVerifyRateLimitEmailWindowSeconds,
      ],
      [
        `domain:${sha256(domain)}`,
        config.emailVerifyRateLimitDomainMax,
        config.emailVerifyRateLimitDomainWindowSeconds,
      ],
      [
        `ip:${ip}`,
        config.emailVerifyRateLimitIpMax,
        config.emailVerifyRateLimitIpWindowSeconds,
      ],
    ] as const
  ).map(([suffix, max, windowSeconds]) => ({
    key: `oidc:email-verify:${suffix}`,
    max,
    windowSeconds,
  }));
}

function isInteractionSessionNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const err = error as {
    status?: unknown;
    statusCode?: unknown;
    error_description?: unknown;
  };
  return (
    error.name === "SessionNotFound" ||
    ((err.status ?? err.statusCode) === 400 &&
      err.error_description === "interaction session not found")
  );
}

export function createInteractionRouter(
  config: StaticConfig,
  interactions: OidcInteractionPort,
  services: OidcRuntime,
  persistence: Pick<PersistenceModules, "clients" | "artifacts">,
  rateLimitService: RateLimitService,
): express.Router {
  const router = express.Router();
  const formParser = express.urlencoded({
    extended: false,
    limit: "16kb",
    parameterLimit: 10,
  });

  const sendErrorPage = (
    res: Response,
    status: number,
    title: string,
    msg: string,
    heading = false,
  ) => {
    res
      .status(status)
      .send(
        renderPage(
          title,
          `${heading ? `<h1>${escapeHtml(title)}</h1>` : ""}${alertTag(msg, "error")}`,
        ),
      );
  };
  const sendUnsupported = (res: Response) => {
    res
      .status(400)
      .send(renderPage("不支持的交互类型", "<p>当前交互类型暂不支持。</p>"));
  };
  const sendUnavailable = (res: Response) => {
    res.setHeader("Retry-After", "60");
    sendErrorPage(res, 503, "服务暂不可用", "限流服务暂时不可用，请稍后重试。");
  };
  const requireCsrf = (
    req: Request,
    res: Response,
    uid: string,
    flow: CsrfFlow,
  ) => {
    if (validateCsrf(req, config, uid, flow)) return true;
    sendErrorPage(res, 400, "无效请求", "CSRF 校验失败，请刷新后重试。");
    return false;
  };
  const sendLogin = (
    res: Response,
    uid: string,
    status: number,
    error?: string,
  ) =>
    res
      .status(status)
      .send(
        loginView(res, uid, issueCsrfToken(res, config, uid, "login"), error),
      );
  const sendConsent = (
    res: Response,
    uid: string,
    status: number,
    details: any,
    displayName?: string,
    error?: string,
  ) =>
    res
      .status(status)
      .send(
        consentView(
          res,
          uid,
          issueCsrfToken(res, config, uid, "consent"),
          details,
          error,
          displayName,
        ),
      );
  const sendProfileEmail = (
    res: Response,
    uid: string,
    status: number,
    opts: Parameters<typeof profileEmailView>[2],
  ) =>
    res
      .status(status)
      .send(
        profileEmailView(
          uid,
          issueCsrfToken(res, config, uid, "profile"),
          opts,
        ),
      );
  const sendProfileVerify = (
    res: Response,
    uid: string,
    status: number,
    opts: Parameters<typeof profileVerifyCodeView>[3],
  ) =>
    res
      .status(status)
      .send(
        profileVerifyCodeView(
          res,
          uid,
          issueCsrfToken(res, config, uid, "profile"),
          opts,
        ),
      );

  const handle =
    (fn: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        await fn(req, res);
      } catch (error) {
        if (isInteractionSessionNotFound(error)) {
          console.warn("[oidc-op] stale interaction request", error);
          res.setHeader("Cache-Control", "no-store");
          sendErrorPage(
            res,
            400,
            "登录流程已过期",
            "当前登录授权流程已完成或已过期，请返回业务系统重新发起登录。",
            true,
          );
          return;
        }
        next(error);
      }
    };

  const requireLogin = async (req: Request, res: Response, uid: string) => {
    const details = await interactions.details(req, res);
    if (details.prompt.name !== "login" || details.uid !== uid) {
      sendUnsupported(res);
      return null;
    }
    return details;
  };
  const findClient = (details: { params?: { client_id?: unknown } }) =>
    typeof details.params?.client_id === "string"
      ? persistence.clients.findOidcClient(details.params.client_id)
      : Promise.resolve(null);
  const finishLogin = (
    req: Request,
    res: Response,
    pending: PendingInteractionLogin,
  ) =>
    interactions.finishLogin(req, res, {
      accountId: pending.principal.subjectId,
      authTime: pending.authTime,
    });
  const cooldownLeft = (
    nextResendAt: number,
    now = Math.floor(Date.now() / 1000),
  ) => Math.max(0, nextResendAt - now);

  router.get(
    "/:uid",
    handle(async (req, res) => {
      const details = await interactions.details(req, res);
      const uid =
        typeof details?.uid === "string" && details.uid
          ? details.uid
          : routeParam(req, "uid");
      if (details.prompt.name === "consent") {
        const client = await findClient(details);
        if (client?.autoConsent) {
          await interactions.finishConsent(req, res, details);
          return;
        }
        sendConsent(res, uid, 200, details, client?.displayName);
        return;
      }
      if (details.prompt.name !== "login") {
        sendUnsupported(res);
        return;
      }
      if (await persistence.artifacts.getInteractionLogin(uid)) {
        res.redirect(302, `/interaction/${encodeURIComponent(uid)}/profile`);
        return;
      }
      sendLogin(res, uid, 200);
    }),
  );

  router.post(
    "/:uid/consent",
    formParser,
    handle(async (req, res) => {
      const uid = routeParam(req, "uid");
      if (!requireCsrf(req, res, uid, "consent")) return;
      const details = await interactions.details(req, res);
      if (details.prompt.name !== "consent") {
        sendUnsupported(res);
        return;
      }
      const action =
        typeof req.body?.action === "string" ? req.body.action : "";
      if (action === "approve") {
        await interactions.finishConsent(req, res, details);
        return;
      }
      if (action === "deny") {
        await interactions.denyConsent(req, res);
        return;
      }
      sendConsent(
        res,
        uid,
        400,
        details,
        (await findClient(details))?.displayName,
        "请选择允许或拒绝。",
      );
    }),
  );

  router.post(
    "/:uid/login",
    formParser,
    handle(async (req, res) => {
      const uid = routeParam(req, "uid");
      if (!requireCsrf(req, res, uid, "login")) return;
      const details = await requireLogin(req, res, uid);
      if (!details) return;
      if (
        !(await persistence.artifacts.tryAcquireLoginGate(
          uid,
          LOGIN_GATE_TTL_SECONDS,
        ))
      ) {
        sendErrorPage(
          res,
          400,
          "正在处理登录",
          "当前登录请求正在处理中，请稍候重试。",
        );
        return;
      }
      try {
        const result = await executeInteractiveLogin({
          config,
          rateLimitService,
          interactiveAuthenticator: services.interactiveAuthenticator,
          request: req,
          logLabel: "interactive",
          emptyAccountKey: "unknown",
        });
        if (result.status === "invalid_length") {
          sendLogin(res, uid, 400, "账号或密码长度无效。");
          return;
        }
        if (result.status === "attempt_rate_limited") {
          sendErrorPage(
            res,
            429,
            "尝试过于频繁",
            `${result.retryAfterSeconds} 秒后再试。`,
          );
          return;
        }
        if (result.status === "failure_rate_limited") {
          sendErrorPage(
            res,
            429,
            "失败次数过多",
            `失败次数过多，请在 ${result.retryAfterSeconds} 秒后重试。`,
          );
          return;
        }
        if (
          result.status === "upstream_unavailable" ||
          result.status === "unavailable"
        ) {
          sendUnavailable(res);
          return;
        }
        if (result.status !== "ok") {
          sendLogin(res, uid, 401, "登录失败，请检查账号或密码后重试。");
          return;
        }
        const { principal } = result;
        const authTime = Math.floor(Date.now() / 1000);
        const scopes = new Set(
          typeof details.params?.scope === "string"
            ? details.params.scope.split(/\s+/).filter(Boolean)
            : [],
        );
        if (
          scopes.has("email") &&
          (!principal.email ||
            (config.emailVerificationEnabled && !principal.emailVerified))
        ) {
          await persistence.artifacts.saveInteractionLogin(uid, {
            principal,
            authTime,
          });
          res.redirect(302, `/interaction/${encodeURIComponent(uid)}/profile`);
          return;
        }
        await finishLogin(req, res, { principal, authTime });
      } finally {
        await persistence.artifacts
          .releaseLoginGate(uid)
          .catch(() => undefined);
      }
    }),
  );

  router.get(
    "/:uid/profile",
    handle(async (req, res) => {
      const uid = routeParam(req, "uid");
      if (!(await requireLogin(req, res, uid))) return;
      const pending = await persistence.artifacts.getInteractionLogin(uid);
      if (!pending) {
        res.redirect(302, `/interaction/${encodeURIComponent(uid)}`);
        return;
      }
      if (config.emailVerificationEnabled && pending.emailVerification) {
        sendProfileVerify(res, uid, 200, {
          email: pending.emailVerification.email,
          resendCooldownSeconds: cooldownLeft(
            pending.emailVerification.nextResendAt,
          ),
        });
        return;
      }
      sendProfileEmail(res, uid, 200, {
        verificationEnabled: config.emailVerificationEnabled,
        email: pending.principal.email,
      });
    }),
  );

  async function handleSendCode(
    req: Request,
    res: Response,
    uid: string,
    pending: PendingInteractionLogin,
    now: number,
  ) {
    const rawEmail =
      typeof req.body?.email === "string"
        ? req.body.email
        : pending.emailVerification?.email;
    const email =
      typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    if (!isValidEmail(email)) {
      sendProfileEmail(res, uid, 400, {
        email,
        error: "请输入有效的邮箱地址。",
        verificationEnabled: true,
      });
      return;
    }
    if (
      pending.emailVerification?.email === email &&
      pending.emailVerification.nextResendAt > now
    ) {
      const left = pending.emailVerification.nextResendAt - now;
      sendProfileVerify(res, uid, 429, {
        email,
        error: `请在 ${left} 秒后再重试发送。`,
        resendCooldownSeconds: left,
      });
      return;
    }
    let rl;
    try {
      rl = await consumeRateLimitChecks(
        rateLimitService,
        emailVerifyChecks(
          config,
          pending.principal.subjectId,
          email,
          resolveTrustedExpressRequestIp(config, req),
        ),
      );
    } catch (error) {
      if (error instanceof RateLimitUnavailableError) {
        sendUnavailable(res);
        return;
      }
      throw error;
    }
    if (rl.decision && !rl.decision.allowed) {
      const retry = rl.decision.retryAfterSeconds;
      res.setHeader("Retry-After", String(retry));
      const error = `发送过于频繁，请在 ${retry} 秒后再试。`;
      if (pending.emailVerification?.email === email) {
        sendProfileVerify(res, uid, 429, {
          email,
          error,
          resendCooldownSeconds: retry,
        });
      } else {
        sendProfileEmail(res, uid, 429, {
          email,
          error,
          verificationEnabled: true,
        });
      }
      return;
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    try {
      await persistence.artifacts.saveInteractionLogin(uid, {
        ...pending,
        emailVerification: {
          email,
          codeHash: hashEmailCode(config, uid, email, code),
          expiresAt: now + config.emailVerifyCodeTtlSeconds,
          attempts: 0,
          nextResendAt: now + config.emailVerifyResendCooldownSeconds,
        },
      });
    } catch (error) {
      await resetRateLimitKeys(rateLimitService, rl.consumedKeys);
      throw error;
    }
    try {
      await services.emailSender.sendVerificationCode({
        to: email,
        code,
        interactionUid: uid,
        expiresInSeconds: config.emailVerifyCodeTtlSeconds,
      });
    } catch (error) {
      console.error("[oidc-op] email verification send failed", error);
      await persistence.artifacts.saveInteractionLogin(uid, pending);
      await resetRateLimitKeys(rateLimitService, rl.consumedKeys);
      sendProfileEmail(res, uid, 503, {
        email,
        error: "验证码发送失败，请稍后重试。",
        verificationEnabled: true,
      });
      return;
    }
    sendProfileVerify(res, uid, 200, {
      email,
      notice: "验证码已发送，请前往邮箱查看。",
      resendCooldownSeconds: config.emailVerifyResendCooldownSeconds,
    });
  }

  async function handleVerifyCode(
    req: Request,
    res: Response,
    uid: string,
    pending: PendingInteractionLogin,
    now: number,
  ) {
    const v = pending.emailVerification;
    if (!v) {
      sendProfileEmail(res, uid, 400, {
        error: "请先发送验证码。",
        verificationEnabled: true,
        email: pending.principal.email,
      });
      return;
    }
    const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
    if (!/^\d{6}$/.test(code)) {
      sendProfileVerify(res, uid, 400, {
        email: v.email,
        error: "请输入 6 位数字验证码。",
        resendCooldownSeconds: cooldownLeft(v.nextResendAt, now),
      });
      return;
    }
    const result = await persistence.artifacts.verifyInteractionEmailCode(
      uid,
      v.codeHash,
      hashEmailCode(config, uid, v.email, code),
      now,
      config.emailVerifyMaxAttempts,
    );
    if (result.status === "incorrect") {
      sendProfileVerify(res, uid, 400, {
        email: result.email,
        error: `验证码错误，还可尝试 ${result.attemptsRemaining} 次。`,
        resendCooldownSeconds: cooldownLeft(result.nextResendAt, now),
      });
      return;
    }
    if (result.status === "expired" || result.status === "locked") {
      sendProfileEmail(res, uid, 400, {
        email: result.email,
        error:
          result.status === "expired"
            ? "验证码已过期，请重新发送。"
            : "验证码尝试次数过多，请重新发送。",
        verificationEnabled: true,
      });
      return;
    }
    if (result.status === "missing" || result.status === "stale") {
      res.redirect(303, `/interaction/${encodeURIComponent(uid)}/profile`);
      return;
    }
    if (result.status !== "verified")
      throw new Error("unexpected email verification result");
    await services.interactiveAuthenticator.setVerifiedEmail(
      result.pending.principal.subjectId,
      result.email,
    );
    await finishLogin(req, res, result.pending);
    await persistence.artifacts.deleteInteractionLogin(uid);
  }

  router.post(
    "/:uid/profile",
    formParser,
    handle(async (req, res) => {
      const uid = routeParam(req, "uid");
      if (!(await requireLogin(req, res, uid))) return;
      if (!requireCsrf(req, res, uid, "profile")) return;
      const pending = await persistence.artifacts.getInteractionLogin(uid);
      if (!pending) {
        res.redirect(302, `/interaction/${encodeURIComponent(uid)}`);
        return;
      }
      if (!config.emailVerificationEnabled) {
        const email =
          typeof req.body?.email === "string"
            ? req.body.email.trim().toLowerCase()
            : "";
        if (!isValidEmail(email)) {
          sendProfileEmail(res, uid, 400, {
            email,
            error: "请输入有效的邮箱地址。",
            verificationEnabled: false,
          });
          return;
        }
        await services.interactiveAuthenticator.setEmail(
          pending.principal.subjectId,
          email,
        );
        await finishLogin(req, res, pending);
        await persistence.artifacts.deleteInteractionLogin(uid);
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const action =
        typeof req.body?.action === "string" ? req.body.action : "send_code";
      if (action === "send_code")
        return handleSendCode(req, res, uid, pending, now);
      if (action === "verify_code")
        return handleVerifyCode(req, res, uid, pending, now);
      sendProfileEmail(res, uid, 400, {
        error: "无效操作，请重试。",
        verificationEnabled: true,
        email: pending.principal.email,
      });
    }),
  );

  return router;
}
