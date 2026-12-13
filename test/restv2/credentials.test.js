const cds = require("@sap/cds");
const http = require("http");
const https = require("https");
const { inspect } = require("util");

cds.test().in(__dirname);
const log = cds.test.log();

const wait = require("node:timers/promises").setTimeout;

const CLIENT_SECRET = "FAKE_CLIENT_SECRET_4711";
const PRIVATE_KEY = "FAKE_PRIVATE_KEY_4711";
const PASSWORD = "FAKE_PASSWORD_4711";
const BASIC = Buffer.from("test-user:" + PASSWORD).toString("base64");
const SECRETS = [CLIENT_SECRET, PRIVATE_KEY, PASSWORD, BASIC];

const expectNoSecrets = (text) => {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
};

// The token request carries credentials in its body (or TLS agent), and failures end up in
// thrown errors, logs, and the outbox's lastError. None of them may contain a credential.
describe("audit-log-to-restv2 keeps credentials out of errors and logs", () => {
  let mock, status, requests;

  beforeAll(async () => {
    // All https requests of the plugin are routed to a local plain http mock, so nothing leaves the machine
    mock = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push({ url: req.url, body });
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized", error_description: "Bad credentials" }));
      });
    });
    await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const { port } = mock.address();
    jest.spyOn(https, "request").mockImplementation((url, options, cb) => {
      const { pathname, search } = new URL(url);
      // eslint-disable-next-line no-unused-vars
      const { agent, ...rest } = options;
      return http.request(`http://127.0.0.1:${port}${pathname}${search}`, rest, cb);
    });

    for (const id of ["audit-log", "persistent-queue", "queue", "persistent-outbox", "outbox"])
      cds.log(id, "trace");
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await new Promise((resolve) => mock.close(resolve));
  });

  beforeEach(() => {
    requests = [];
  });

  const connect = (name, credentials) =>
    cds.connect.to(name, { impl: require.resolve("../../srv/log2restv2"), credentials });

  const oauth2 = (uaa = {}) => ({
    url: "https://auditlog.example.invalid/premium",
    uaa: {
      url: "https://uaa.example.invalid",
      tenantid: "provider-tenant",
      clientid: "test-client-id",
      ...uaa
    }
  });

  const emitAndCatch = async (srv) => {
    const event = { data: { user: "alice", action: "test" }, tenant: "subscriber-tenant" };
    const err = await cds
      .unqueued(srv)
      .emit("SecurityEvent", event)
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    return err;
  };

  for (const statusCode of [401, 500]) {
    describe(`token endpoint returns ${statusCode}`, () => {
      beforeEach(() => (status = statusCode));

      test("client secret is neither in the error nor in the logs", async () => {
        const srv = await connect(
          `al-secret-${statusCode}`,
          oauth2({ clientsecret: CLIENT_SECRET })
        );
        const err = await emitAndCatch(srv);

        // the secret was actually sent, so its absence below is not vacuous
        expect(requests[0].url).toBe("/oauth/token");
        expect(requests[0].body).toContain(CLIENT_SECRET);

        expectNoSecrets(inspect(err, { depth: Infinity, showHidden: true }));
        expectNoSecrets(JSON.stringify(err));
        expectNoSecrets(log.output);

        // the error still tells what failed
        expect(err.request).toMatchObject({
          method: "POST",
          url: "https://uaa.example.invalid/oauth/token",
          body: expect.stringContaining("client_secret=***")
        });
        expect(err.request.body).toContain("client_id=test-client-id");
        expect(err.response).toMatchObject({ statusCode, body: { error: "unauthorized" } });
        expect(err.unrecoverable).toBe(statusCode === 401 ? true : undefined);
        // trace logging is active, so the masked body was logged
        expect(log.output).toMatch(/Request body of failed audit-log/);
      });

      test("client certificate key is neither in the error nor in the logs", async () => {
        const srv = await connect(
          `al-x509-${statusCode}`,
          oauth2({
            "credential-type": "x509",
            certurl: "https://uaa.cert.example.invalid",
            certificate: "FAKE_CERTIFICATE",
            key: PRIVATE_KEY
          })
        );
        const err = await emitAndCatch(srv);

        expect(requests[0].url).toBe("/oauth/token");
        expect(err.request.body).not.toContain("client_secret");
        expectNoSecrets(inspect(err, { depth: Infinity, showHidden: true }));
        expectNoSecrets(log.output);
      });
    });
  }

  test("basic auth password of the standard plan is neither in the error nor in the logs", async () => {
    status = 401;
    const srv = await connect("al-standard", {
      url: "https://auditlog.example.invalid",
      user: "test-user",
      password: PASSWORD
    });
    const err = await emitAndCatch(srv);

    expect(requests[0].url).toBe("/audit-log/v2/security-events");
    expect(err.request.headers.authorization).toBe("Basic ***");
    expectNoSecrets(inspect(err, { depth: Infinity, showHidden: true }));
    expectNoSecrets(log.output);
  });

  test("client secret is not in the outbox's lastError", async () => {
    status = 401;
    const audit = await cds.connect.to("audit-log");
    expect(audit.queued?.kind).toBe("persistent-queue");

    await audit.log("SecurityEvent", { data: { user: "alice", action: "test" } });

    // the queue processes the message asynchronously
    const failedMessages = async (attempts = 100) => {
      const messages = await SELECT.from("cds.outbox.Messages").where("lastError is not null");
      if (messages.length || !attempts) return messages;
      await wait(20);
      return failedMessages(attempts - 1);
    };
    const messages = await failedMessages();
    expect(messages).toHaveLength(1);
    expect(requests.some((r) => r.body.includes(CLIENT_SECRET))).toBe(true);
    expect(messages[0].lastError).toMatch(/Request failed with: 401/);
    expectNoSecrets(messages[0].lastError);
    expectNoSecrets(log.output);
  });
});
