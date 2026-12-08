import type { IdeTarget } from "../schema/team.js";

const SAFE_TOKEN_RE = /^[a-zA-Z0-9_-]+$/;
const FORBIDDEN_BODY_RE = /["$`%\\\r\n]/;

function buildLauncherBody(argsExpr: string, onMissing: "fail-open" | "mcp-error"): string {
  const fallback =
    onMissing === "fail-open"
      ? "process.exit(0);"
      : "console.error('agent-studio CLI not found. Install the Agent Studio VS Code/Antigravity extension or run: npm i -g @jakehesson/agent-studio');process.exit(1);";

  const body = [
    "const f=require('node:fs'),p=require('node:path'),o=require('node:os'),c=require('node:child_process');",
    `const a=${argsExpr};`,
    "const w=process.platform==='win32';",
    "const q=String.fromCharCode(34);",
    "const cw=p.resolve(process.cwd());",
    "const norm=(x)=>{const r=p.resolve(x);return w?r.toLowerCase():r;};",
    "const real=(x)=>{try{return norm(f.realpathSync(x));}catch{return norm(x);}};",
    "const sep=(x)=>x.endsWith(p.sep)?x:x+p.sep;",
    "const inCwd=(x)=>{const b=norm(cw),rb=real(cw),ax=norm(x),rx=real(x);return ax===b||ax.startsWith(sep(b))||rx===rb||rx.startsWith(sep(rb));};",
    "const h0=(process.env.AGENT_STUDIO_HOME||'').trim();",
    "const h=h0&&p.isAbsolute(h0)&&!inCwd(h0)?h0:p.join(o.homedir(),'.agent-studio');",
    "const runNode=(x)=>{try{if(f.statSync(x).isFile()){const r=c.spawnSync(process.execPath,[x,...a],{stdio:'inherit'});if(!r.error)process.exit(r.status===null?1:r.status);}}catch{}};",
    "const runBin=(x)=>{try{f.accessSync(x,w?f.constants.F_OK:f.constants.X_OK);if(f.statSync(x).isFile()){const r=c.spawnSync(x,a,{stdio:'inherit',shell:false});if(!r.error)process.exit(r.status===null?1:r.status);}}catch{}};",
    "runNode(p.join(h,'bin','studio-cli.mjs'));",
    "for(const d of (process.env.PATH||'').split(p.delimiter)){const t=d.trim().replaceAll(q,'');if(!t||!p.isAbsolute(t)||inCwd(t))continue;runNode(p.join(t,'studio-cli.mjs'));if(f.existsSync(p.join(t,w?'agent-studio.cmd':'agent-studio'))){for(const j of [p.join(t,'node_modules','@jakehesson','agent-studio','dist','cli','index.js'),p.join(t,'node_modules','agent-studio','dist','cli','index.js'),p.join(t,'..','lib','node_modules','@jakehesson','agent-studio','dist','cli','index.js'),p.join(t,'..','lib','node_modules','agent-studio','dist','cli','index.js')])runNode(j);}runBin(p.join(t,w?'agent-studio.exe':'agent-studio'));}",
    fallback,
  ].join("");

  if (FORBIDDEN_BODY_RE.test(body)) {
    throw new Error("Portable launcher body contains shell-unsafe characters.");
  }
  return body;
}

export function buildPortableHookCommand(
  ide: IdeTarget,
  eventName: string,
): string {
  if (!SAFE_TOKEN_RE.test(ide)) {
    throw new Error(`Invalid IDE target for hook command: ${ide}`);
  }
  if (!SAFE_TOKEN_RE.test(eventName)) {
    throw new Error(`Invalid event name for hook command: ${eventName}`);
  }
  // Keep 'agent-studio hook-emit --ide <ide> --event <ev>' verbatim so HOOK_TAG_NEEDLE
  // and doctor/compiler checks continue to identify managed hook entries.
  const argsExpr = `'agent-studio hook-emit --ide ${ide} --event ${eventName}'.split(' ').slice(1)`;
  const body = buildLauncherBody(argsExpr, "fail-open");
  return `node -e "${body}"`;
}

export function buildPortableMcpSpec(): {
  command: "node";
  args: ["-e", string];
} {
  const body = buildLauncherBody("['mcp']", "mcp-error");
  return {
    command: "node",
    args: ["-e", body],
  };
}
