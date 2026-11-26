import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { companionUsage } from "../src/adapters/providers/codex-companion.ts"

const originalHome = process.env.CODEX_HOME
const originalFetch = globalThis.fetch
let home = ""
const token = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.x`
const native = { type: "oauth" as const, methodID: "chatgpt-token-sharing", metadata: { clientID: "client" }, access: token({ iss: "https://auth.openai.com", aud: "https://api.openai.com/v1", client_id: "client", scope: "chatgpt.tokens.use.direct" }) }

async function setup() {
  home = await mkdtemp(join(tmpdir(), "usage-companion-test-"))
  process.env.CODEX_HOME = home
  await writeFile(join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: token({ exp: Date.now() / 1000 + 3600 }), account_id: "account" } }))
}

afterEach(async () => {
  globalThis.fetch = originalFetch
  if (originalHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = originalHome
  if (home) await rm(home, { recursive: true, force: true })
  home = ""
})

test("reads usage only after matching the OpenCode registration", async () => {
  await setup()
  let calls = 0
  globalThis.fetch = async () => new Response(JSON.stringify(++calls === 1 ? { items: [{ id: "client" }] } : { rate_limit: {} }))
  assert.deepEqual(await companionUsage(async () => native), { rate_limit: {} })
  assert.equal(calls, 2)
})

test("rejects a mismatched companion before reading plan usage", async () => {
  await setup()
  let calls = 0
  globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ items: [{ id: "other" }] })) }
  await assert.rejects(companionUsage(async () => native), /does not match/)
  assert.equal(calls, 1)
})

test("rejects non-file credential storage without a network request", async () => {
  await setup()
  await writeFile(join(home, "config.toml"), 'cli_auth_credentials_store = "keyring"\n')
  globalThis.fetch = async () => { throw new Error("unexpected network request") }
  await assert.rejects(companionUsage(async () => native), /file-backed/)
})

test("rejects account changes during the request", async () => {
  await setup()
  let calls = 0
  globalThis.fetch = async () => new Response(JSON.stringify(++calls === 1 ? { items: [{ id: "client" }] } : { rate_limit: {} }))
  let resolutions = 0
  await assert.rejects(companionUsage(async () => ++resolutions === 1 ? native : { ...native, access: "changed" }), /Account changed/)
})
