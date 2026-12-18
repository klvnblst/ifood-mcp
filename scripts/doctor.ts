/**
 * Read-only health check ("doctor") for a local iFood MCP installation.
 * Prints status and actionable fixes without ever printing tokens or secrets.
 *
 *   npm run doctor
 */

import "dotenv/config";

import { execFileSync } from "child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { connect } from "net";
import { homedir } from "os";
import { join, resolve } from "path";

type Level = "OK" | "WARN" | "FAIL";
let failures = 0;
let warnings = 0;

function report(level: Level, label: string, detail: string) {
  const icon = level === "OK" ? "✅" : level === "WARN" ? "⚠️ " : "❌";
  if (level === "FAIL") failures++;
  if (level === "WARN") warnings++;
  console.log(`${icon} ${label}: ${detail}`);
}

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out: out.trim() };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, out: (err.stdout || err.stderr || err.message || "").trim() };
  }
}

function newestMtimeMs(dir: string): number {
  let max = 0;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) max = Math.max(max, newestMtimeMs(full));
    else max = Math.max(max, statSync(full).mtimeMs);
  }
  return max;
}

async function checkPortOpen(port: number): Promise<boolean> {
  return new Promise((resolveDone) => {
    const sock = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolveDone(ok);
    };
    sock.setTimeout(1000, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

function checkPrivateFile(path: string, label: string, required = false) {
  if (!existsSync(path)) {
    report(required ? "FAIL" : "WARN", label, `não encontrado (${path})`);
    return;
  }
  const mode = statSync(path).mode & 0o777;
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    report("FAIL", label, `permissão muito aberta (${mode.toString(8)}). Rode: chmod 600 ${path}`);
  } else {
    report("OK", label, `presente (${mode.toString(8)})`);
  }
}

async function main() {
  console.log("=== iFood MCP · Diagnóstico (sem segredos) ===\n");

  // 1. .env & required config keys
  const envPath = resolve(".env");
  checkPrivateFile(envPath, "Arquivo .env", true);
  const missing: string[] = [];
  if (!process.env.MCP_JWT_SECRET || process.env.MCP_JWT_SECRET.length < 32) missing.push("MCP_JWT_SECRET (>=32 chars)");
  if (!process.env.ALLOWED_IFOOD_ACCOUNT_IDS?.trim()) missing.push("ALLOWED_IFOOD_ACCOUNT_IDS");
  if (!process.env.IFOOD_TOKEN_ENCRYPTION_KEY || process.env.IFOOD_TOKEN_ENCRYPTION_KEY.length < 32) {
    missing.push("IFOOD_TOKEN_ENCRYPTION_KEY (>=32 chars)");
  }
  if (missing.length) report("WARN", "Variáveis de ambiente", `faltando: ${missing.join(", ")}`);
  else report("OK", "Variáveis de ambiente", "chaves obrigatórias configuradas");

  if (process.env.CHECKOUT_APPROVAL_PIN?.trim() && !process.env.CHECKOUT_APPROVAL_PIN_HASH?.trim()) {
    report("WARN", "PIN de compra", "em texto puro no .env — converta com `npm run pin:set -- --from-env`");
  } else if (process.env.CHECKOUT_APPROVAL_PIN_HASH?.trim()) {
    report("OK", "PIN de compra", "armazenado como hash scrypt");
  } else {
    report("WARN", "PIN de compra", "não configurado (compras desativadas)");
  }

  // 2. Build freshness
  if (existsSync("src") && existsSync("build/http-server.js")) {
    const srcTime = newestMtimeMs("src");
    const buildTime = newestMtimeMs("build");
    if (srcTime > buildTime + 1000) report("WARN", "Build", "src/ é mais novo que build/ — rode `npm run build`");
    else report("OK", "Build", "build/ atualizado");
  } else {
    report("FAIL", "Build", "build/http-server.js ausente — rode `npm run build`");
  }

  // 3. Git pre-commit hook
  const hooks = run("git", ["config", "--get", "core.hooksPath"]);
  if (hooks.ok && hooks.out === ".githooks") report("OK", "Hook anti-segredo", "core.hooksPath=.githooks ativo");
  else report("WARN", "Hook anti-segredo", "ative com: git config core.hooksPath .githooks");

  // 4. Local state files
  const stateDir = join(homedir(), ".ifood-mcp");
  checkPrivateFile(process.env.IFOOD_STATE_FILE || join(stateDir, "http-state.enc"), "Estado de login (http-state.enc)");
  checkPrivateFile(process.env.PASSKEY_STORE_PATH || join(stateDir, "passkeys.json"), "Passkeys (Face ID)");
  const legacy = join(homedir(), ".ifood-tokens.json");
  if (existsSync(legacy)) report("FAIL", "Arquivo legado", `${legacy} tem token em texto puro — apague-o!`);

  // 5. Systemd services (Linux)
  if (process.platform === "linux") {
    const mcpSvc = run("systemctl", ["--user", "is-active", "ifood-mcp.service"]);
    report(mcpSvc.ok ? "OK" : "FAIL", "Serviço ifood-mcp", mcpSvc.out || "inativo");

    const chromeSvcName = process.env.IFOOD_BROWSER_START_SERVICE?.trim() || "ifood-chrome";
    const chromeEnabled = run("systemctl", ["--user", "is-enabled", chromeSvcName]);
    const chromeActive = run("systemctl", ["--user", "is-active", chromeSvcName]);
    if (chromeEnabled.out === "enabled") {
      report("WARN", `Serviço ${chromeSvcName}`, "está enabled (deveria ficar disabled para abrir sob demanda)");
    } else {
      report("OK", `Serviço ${chromeSvcName}`, `estado=${chromeActive.out || "inactive"} (sob demanda)`);
    }
  }

  // 6. Chrome DevToolsActivePort (attach mode)
  if (process.env.IFOOD_TRANSPORT === "browser" && process.env.IFOOD_BROWSER_MODE === "attach") {
    const dir = process.env.IFOOD_BROWSER_ATTACH_DIR || join(homedir(), ".config", "google-chrome");
    const portFile = join(dir, "DevToolsActivePort");
    if (!existsSync(portFile)) {
      report("WARN", "Chrome do iFood", `DevToolsActivePort ausente em ${dir} (abra o Chrome do iFood e ative chrome://inspect/#remote-debugging)`);
    } else {
      const [portStr] = readFileSync(portFile, "utf8").trim().split("\n");
      const open = /^\d+$/.test(portStr) ? await checkPortOpen(Number(portStr)) : false;
      report("OK", "Chrome do iFood", open ? `aberto e ouvindo em 127.0.0.1:${portStr}` : "fechado no momento (abre sob demanda quando o bot precisar)");
    }
  }

  // 7. Local /healthz probe
  const port = Number(process.env.PORT ?? 3000);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) {
      report("FAIL", "Servidor HTTP (/healthz)", `HTTP ${res.status}`);
    } else {
      const h = (await res.json()) as {
        ok?: boolean;
        sessions?: number;
        transport?: string;
        chrome?: { connected?: boolean; mode?: string };
        telegram?: { running?: boolean; botUsername?: string; consecutiveErrors?: number; lastError?: string };
        checkout?: { enabled?: boolean; passkeys?: number };
      };
      report(
        "OK",
        "Servidor HTTP (/healthz)",
        `online na porta ${port} · sessões=${h.sessions ?? "?"} · transporte=${h.transport ?? "?"}`
      );
      if (h.telegram) {
        if (!h.telegram.running) report("FAIL", "Bot Telegram de aprovação", "parado");
        else if ((h.telegram.consecutiveErrors ?? 0) >= 3) {
          report("WARN", "Bot Telegram de aprovação", `${h.telegram.consecutiveErrors} erros seguidos: ${h.telegram.lastError ?? "?"}`);
        } else {
          report("OK", "Bot Telegram de aprovação", `@${h.telegram.botUsername ?? "?"} ativo`);
        }
      }
      if (h.checkout) {
        report(
          h.checkout.enabled ? "OK" : "WARN",
          "Trava de compra",
          h.checkout.enabled ? `ativa (${h.checkout.passkeys ?? 0} passkey(s))` : "desativada"
        );
      }
    }
  } catch (e) {
    report("FAIL", "Servidor HTTP (/healthz)", `não respondeu em 127.0.0.1:${port} (${(e as Error).message})`);
  }

  // 8. Tailscale serve (when APPROVAL_PUBLIC_URL is https)
  const approvalUrl = process.env.APPROVAL_PUBLIC_URL?.trim();
  if (approvalUrl?.startsWith("https://")) {
    const ts = run("tailscale", ["serve", "status"]);
    if (!ts.ok) {
      report("WARN", "Tailscale serve", `não foi possível consultar (${ts.out})`);
    } else if (/funnel/i.test(ts.out)) {
      report("FAIL", "Tailscale serve", "ATENÇÃO: Funnel detectado! Use apenas `tailscale serve` (tailnet only).");
    } else if (ts.out.includes(`127.0.0.1:${process.env.APPROVAL_PORT ?? 3939}`)) {
      report("OK", "Tailscale serve", "publicando aprovação apenas na tailnet");
    } else {
      report("WARN", "Tailscale serve", `não parece apontar para 127.0.0.1:${process.env.APPROVAL_PORT ?? 3939}`);
    }
  }

  console.log(`\nResumo: ${failures} falha(s), ${warnings} aviso(s).`);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
