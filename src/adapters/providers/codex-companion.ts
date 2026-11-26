import { open } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

type OAuth = { type: "oauth"; methodID?: string; access: string; metadata?: Record<string, unknown> }

function claims(token: string): Record<string, any> {
  try {
    const parts = token.split(".")
    if (parts.length !== 3) return {}
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
  } catch { return {} }
}

async function readBounded(path: string): Promise<string> {
  const file = await open(path, "r")
  try {
    const buffer = Buffer.alloc(256 * 1024 + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead === buffer.length) throw new Error("Codex credential file is too large.")
    return buffer.subarray(0, bytesRead).toString("utf8")
  } finally { await file.close() }
}

async function companion(): Promise<{ access: string; account: string }> {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex")
  let config: string
  try { config = await readBounded(join(home, "config.toml")) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot read Codex configuration.")
    config = ""
  }
  const root = config.split(/^\s*\[/m, 1)[0]
  const settings = root.split(/\r?\n/).filter((line) => /^\s*["']?cli_auth_credentials_store["']?\s*=/.test(line))
  if (settings.length > 1 || (settings.length === 1 && !/^\s*["']?cli_auth_credentials_store["']?\s*=\s*["']file["']\s*(?:#.*)?$/.test(settings[0]))) throw new Error("Codex companion requires file-backed credentials.")
  let data: any
  try { data = JSON.parse(await readBounded(join(home, "auth.json"))) }
  catch { throw new Error("Codex companion login is unavailable.") }
  const tokens = data?.tokens
  if ((data?.auth_mode && data.auth_mode !== "chatgpt") || (!data?.auth_mode && data?.OPENAI_API_KEY) || typeof tokens?.access_token !== "string" || typeof tokens?.account_id !== "string" || !tokens.account_id) throw new Error("Codex companion login is unavailable.")
  const payload = claims(tokens.access_token)
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) throw new Error("Codex companion login expired. Sign in to Codex again.")
  for (const token of [tokens.access_token, tokens.id_token].filter(Boolean)) {
    const decoded = claims(token)
    const ids = [decoded["https://api.openai.com/auth"]?.chatgpt_account_id, decoded.chatgpt_account_id, decoded.account_id].filter(Boolean)
    if (ids.some((id) => id !== tokens.account_id)) throw new Error("Codex companion account is inconsistent.")
  }
  return { access: tokens.access_token, account: tokens.account_id }
}

export async function companionUsage(resolve: () => Promise<OAuth | undefined>): Promise<unknown> {
  const native = await resolve()
  const payload = native?.access ? claims(native.access) : {}
  const client = native?.metadata?.clientID
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (native?.methodID !== "chatgpt-token-sharing" || typeof client !== "string" || !client || payload.client_id !== client || payload.iss !== "https://auth.openai.com" || !audience.includes("https://api.openai.com/v1") || typeof payload.scope !== "string" || !payload.scope.split(/\s+/).includes("chatgpt.tokens.use.direct")) throw new Error("Cannot verify the active ChatGPT registration.")
  const codex = await companion()
  const headers = { Authorization: `Bearer ${codex.access}`, "ChatGPT-Account-Id": codex.account, Accept: "application/json" }
  const get = async (path: string) => {
    const response = await fetch(`https://chatgpt.com/backend-api/wham/${path}`, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) })
    if (response.status === 401 || response.status === 403) throw new Error("Codex companion authorization was rejected.")
    if (!response.ok) throw new Error(`Codex usage request failed (${response.status}).`)
    const text = await response.text()
    if (text.length > 1024 * 1024) throw new Error("Codex usage response is too large.")
    return JSON.parse(text)
  }
  const apps = await get("usage/chatpass/apps")
  if (!Array.isArray(apps?.items) || apps.items.length > 128 || apps.has_more === true || apps.next_cursor || apps.items.filter((item: any) => item?.id === client).length !== 1) throw new Error("Codex account does not match the active OpenCode registration.")
  const result = await get("usage")
  const [current, currentCodex] = await Promise.all([resolve(), companion()])
  if (current?.access !== native.access || currentCodex.access !== codex.access || currentCodex.account !== codex.account) throw new Error("Account changed while reading usage.")
  return result
}
