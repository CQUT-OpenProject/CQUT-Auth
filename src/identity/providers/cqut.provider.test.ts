import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { describe, test } from "vite-plus/test";
import { IdentityCoreError, RetryableProviderError } from "../errors.js";
import { CqutCampusVerifierProvider } from "./cqut.provider.js";

const TEST_ACCOUNT = `test-account-${randomUUID()}`;
const TEST_PASSWORD = `test-password-${randomUUID()}`;
const APP_CODE = "officeHallApplicationCode";
const CAS_NAMESPACE = "http://www.yale.edu/tp/cas";
const TEST_TICKET = "ST-test-ticket";
const TEST_AUTH_SERVER_TOKEN = "secret-auth-server-token";

type CasServerOptions = {
  providerTimeoutMs?: number;
  user?: string;
  uid?: string | null;
  userCode?: string | null;
  issueTicket?: boolean;
  loginPageFailures?: number;
  validationStatus?: number;
  validationXml?: string;
};

const casResponse = (body: string) =>
  `<cas:serviceResponse xmlns:cas="${CAS_NAMESPACE}">${body}</cas:serviceResponse>`;

function createSuccessXml(options: CasServerOptions = {}) {
  const user = options.user ?? TEST_ACCOUNT;
  const uid = options.uid === undefined ? user : options.uid;
  const userCode = options.userCode === undefined ? user : options.userCode;
  return casResponse(
    `<cas:authenticationSuccess>` +
      `<cas:user>${user}</cas:user>` +
      (uid === null ? "" : `<cas:uid>${uid}</cas:uid>`) +
      `<cas:authServerToken>${TEST_AUTH_SERVER_TOKEN}</cas:authServerToken>` +
      `<cas:attributes>` +
      (userCode === null ? "" : `<cas:user_code>${userCode}</cas:user_code>`) +
      `<cas:user_name>Ignored Name</cas:user_name>` +
      `<cas:user_user_type>3</cas:user_user_type>` +
      `</cas:attributes></cas:authenticationSuccess>`,
  );
}

async function withCasServer(
  fn: (ctx: {
    baseUrl: string;
    service: string;
    provider: CqutCampusVerifierProvider;
    requests: Array<{
      method: string;
      pathWithQuery: string;
      referer?: string;
    }>;
  }) => Promise<void>,
  options: CasServerOptions = {},
) {
  const requests: Array<{
    method: string;
    pathWithQuery: string;
    referer?: string;
  }> = [];
  let remainingLoginPageFailures = options.loginPageFailures ?? 0;
  const server = createServer((req, res) => {
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "127.0.0.1"}`,
    );
    requests.push({
      method: req.method ?? "GET",
      pathWithQuery: `${url.pathname}${url.search}`,
      ...(typeof req.headers.referer === "string"
        ? { referer: req.headers.referer }
        : {}),
    });

    if (
      url.pathname === `/center-auth-server/${APP_CODE}/cas/login` &&
      req.method === "GET"
    ) {
      const loggedIn = req.headers.cookie?.includes("logged-in=yes") ?? false;
      if (!loggedIn && remainingLoginPageFailures > 0) {
        remainingLoginPageFailures -= 1;
        res.statusCode = 503;
        res.end("try again");
        return;
      }
      if (!loggedIn) {
        res.statusCode = 200;
        res.end("login page");
        return;
      }
      const service = url.searchParams.get("service");
      assert.ok(service);
      const redirect = new URL(service);
      if (options.issueTicket !== false) {
        redirect.searchParams.set("ticket", TEST_TICKET);
      }
      res.statusCode = 302;
      res.setHeader("Location", redirect.toString());
      res.end();
      return;
    }
    if (
      url.pathname === "/center-auth-server/sso/doLogin" &&
      req.method === "POST"
    ) {
      res.setHeader("Set-Cookie", "logged-in=yes; Path=/; HttpOnly");
      res.setHeader("Content-Type", "application/json;charset=utf-8");
      res.end(JSON.stringify({ code: 200, msg: "登录成功" }));
      return;
    }
    if (
      url.pathname === "/center-auth-server/cas/serviceValidate" &&
      req.method === "GET"
    ) {
      res.statusCode = options.validationStatus ?? 200;
      res.setHeader("Content-Type", "application/xml;charset=utf-8");
      res.end(options.validationXml ?? createSuccessXml(options));
      return;
    }
    res.statusCode =
      url.pathname === "/ump/common/login/authSourceAuth/auth" ? 418 : 404;
    res.end("unexpected");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("failed to start test server");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const service = `${baseUrl}/ump/common/login/authSourceAuth/auth?applicationCode=${APP_CODE}`;
  const provider = new CqutCampusVerifierProvider({
    schoolCode: "cqut",
    providerTimeoutMs: options.providerTimeoutMs ?? 3000,
    providerTotalTimeoutMs: 10000,
    uisBaseUrl: baseUrl,
    casApplicationCode: APP_CODE,
    casServiceUrl: service,
  });

  try {
    await fn({ baseUrl, service, provider, requests });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test("zero per-request timeout allows CAS login within the overall deadline", () =>
  withCasServer(
    async ({ provider }) => {
      const identity = await provider.verifyCredentials({
        account: TEST_ACCOUNT,
        password: TEST_PASSWORD,
      });
      assert.equal(identity.schoolUid, TEST_ACCOUNT);
    },
    { providerTimeoutMs: 0 },
  ));

test("CqutCampusVerifierProvider validates a CAS ticket without visiting the portal service", () =>
  withCasServer(async ({ baseUrl, service, provider, requests }) => {
    const identity = await provider.verifyCredentials({
      account: TEST_ACCOUNT,
      password: TEST_PASSWORD,
    });
    assert.equal(identity.schoolUid, TEST_ACCOUNT);
    assert.equal(identity.identityHash, `cqut:${TEST_ACCOUNT}`);
    assert.equal(identity.studentStatus, "active");
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.pathWithQuery.split("?")[0]}`),
      [
        `GET /center-auth-server/${APP_CODE}/cas/login`,
        "POST /center-auth-server/sso/doLogin",
        `GET /center-auth-server/${APP_CODE}/cas/login`,
        "GET /center-auth-server/cas/serviceValidate",
      ],
    );
    assert.equal(
      requests.some((r) =>
        r.pathWithQuery.startsWith("/ump/common/login/authSourceAuth/auth"),
      ),
      false,
    );
    const validationRequest = requests.find((r) =>
      r.pathWithQuery.startsWith("/center-auth-server/cas/serviceValidate?"),
    );
    assert.ok(validationRequest);
    const validationUrl = new URL(validationRequest.pathWithQuery, baseUrl);
    assert.equal(validationUrl.searchParams.get("service"), service);
    assert.equal(validationUrl.searchParams.get("ticket"), TEST_TICKET);
  }));

test("CqutCampusVerifierProvider sends the configured CAS service URL as the delegated login Referer", () =>
  withCasServer(async ({ service, provider, requests }) => {
    await provider.verifyCredentials({
      account: TEST_ACCOUNT,
      password: TEST_PASSWORD,
    });
    const firstCasLogin = requests.find(
      (r) =>
        r.method === "GET" &&
        r.pathWithQuery.startsWith(`/center-auth-server/${APP_CODE}/cas/login`),
    );
    assert.equal(firstCasLogin?.referer, service);
  }));

test("CqutCampusVerifierProvider normalizes the CAS user before deriving the identity key", () =>
  withCasServer(
    async ({ provider }) => {
      const upper = await provider.verifyCredentials({
        account: "  Zhang.SAN  ",
        password: TEST_PASSWORD,
      });
      const lower = await provider.verifyCredentials({
        account: "zhang.san",
        password: TEST_PASSWORD,
      });
      assert.equal(upper.schoolUid, "zhang.san");
      assert.equal(upper.identityHash, "cqut:zhang.san");
      assert.equal(upper.identityHash, lower.identityHash);
    },
    { user: "zhang.san" },
  ));

test("CqutCampusVerifierProvider does not retry past two CAS login attempts", () =>
  withCasServer(
    async ({ provider, requests }) => {
      await assert.rejects(
        provider.verifyCredentials({
          account: TEST_ACCOUNT,
          password: TEST_PASSWORD,
        }),
        RetryableProviderError,
      );
      const casLogins = requests.filter((r) =>
        r.pathWithQuery.startsWith(`/center-auth-server/${APP_CODE}/cas/login`),
      );
      assert.equal(casLogins.length, 2);
      assert.ok(casLogins.every((r) => r.method === "GET"));
      assert.ok(
        !requests.some((r) =>
          r.pathWithQuery.startsWith("/center-auth-server/sso/doLogin"),
        ),
      );
    },
    { loginPageFailures: 2 },
  ));

test("CqutCampusVerifierProvider retries transient CAS login GET failures", () =>
  withCasServer(
    async ({ provider, requests }) => {
      const identity = await provider.verifyCredentials({
        account: TEST_ACCOUNT,
        password: TEST_PASSWORD,
      });
      assert.equal(identity.schoolUid, TEST_ACCOUNT);
      assert.equal(identity.studentStatus, "active");
      assert.deepEqual(
        requests.map((r) => `${r.method} ${r.pathWithQuery.split("?")[0]}`),
        [
          `GET /center-auth-server/${APP_CODE}/cas/login`,
          `GET /center-auth-server/${APP_CODE}/cas/login`,
          "POST /center-auth-server/sso/doLogin",
          `GET /center-auth-server/${APP_CODE}/cas/login`,
          "GET /center-auth-server/cas/serviceValidate",
        ],
      );
    },
    { loginPageFailures: 1 },
  ));

describe("CqutCampusVerifierProvider rejects untrusted CAS ticket results without leaking secrets", () => {
  test.each<
    [
      string,
      CasServerOptions,
      typeof RetryableProviderError | typeof IdentityCoreError,
    ]
  >([
    ["missing service ticket", { issueTicket: false }, RetryableProviderError],
    [
      "authentication failure",
      {
        validationXml: casResponse(
          `<cas:authenticationFailure code="INVALID_TICKET">invalid</cas:authenticationFailure>`,
        ),
      },
      RetryableProviderError,
    ],
    [
      "malformed XML",
      { validationXml: `<cas:serviceResponse xmlns:cas="${CAS_NAMESPACE}">` },
      RetryableProviderError,
    ],
    [
      "oversized XML",
      { validationXml: "x".repeat(65 * 1024) },
      RetryableProviderError,
    ],
    [
      "doctype",
      { validationXml: `<!DOCTYPE serviceResponse>${createSuccessXml()}` },
      RetryableProviderError,
    ],
    [
      "missing user",
      {
        validationXml: casResponse(
          `<cas:authenticationSuccess><cas:uid>${TEST_ACCOUNT}</cas:uid></cas:authenticationSuccess>`,
        ),
      },
      RetryableProviderError,
    ],
    [
      "duplicate user",
      {
        validationXml: casResponse(
          `<cas:authenticationSuccess><cas:user>${TEST_ACCOUNT}</cas:user><cas:user>${TEST_ACCOUNT}</cas:user></cas:authenticationSuccess>`,
        ),
      },
      RetryableProviderError,
    ],
    ["conflicting UID", { uid: "different-account" }, RetryableProviderError],
    [
      "conflicting user_code",
      { userCode: "different-account" },
      RetryableProviderError,
    ],
    [
      "CAS user differs from requested account",
      { user: "different-account" },
      IdentityCoreError,
    ],
    [
      "validation service failure",
      { validationStatus: 503 },
      RetryableProviderError,
    ],
  ])("%s", (_name, options, errorType) =>
    withCasServer(async ({ provider, requests }) => {
      await assert.rejects(
        provider.verifyCredentials({
          account: TEST_ACCOUNT,
          password: TEST_PASSWORD,
        }),
        (error: unknown) => {
          assert.ok(error instanceof errorType);
          assert.doesNotMatch(
            error.message,
            new RegExp(`${TEST_TICKET}|${TEST_AUTH_SERVER_TOKEN}`),
          );
          return true;
        },
      );
      assert.ok(
        requests.filter((r) =>
          r.pathWithQuery.startsWith("/center-auth-server/cas/serviceValidate"),
        ).length <= 1,
      );
    }, options),
  );
});
