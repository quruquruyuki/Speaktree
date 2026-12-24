// マインドマップボイス（声で話すとマインドマップにする）の Supabase Edge Function
//
// アプリから（ログイン済み・ALLOWED_EMAIL のアカウントのみ）:
//   transcribe（録音を文字にする。multipart: file, seconds）
//   build（文章から新しいマップを作る）/ extend（今のマップに、話した分の枝を足す。今ある枝は消さない）
//   list（マップの一覧）/ get（1件読む）/ save（保存）/ remove（消す）
// 表: mv_maps（1マップ1行。tree は {id, text, children:[...]} の入れ子）。RLSは有効・ポリシーなし＝この関数（service role）からだけ読み書き
// 使うシークレット: ALLOWED_EMAIL / ANTHROPIC_API_KEY / OPENAI_API_KEY（ほかのアプリと共通）。GEMINI_API_KEY があれば文字起こしの予備に使う
// モデル: app_settings（app = mindmap）の model（初期値 claude-sonnet-5-6）、transcribe_model（なければ議事録アプリの設定、初期値 gpt-4o-transcribe）
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

async function requireUser(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return null;
  const allowed = env("ALLOWED_EMAIL").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowed.includes((data.user.email ?? "").toLowerCase())) return null;
  return data.user;
}

async function setting(app: string, key: string, fallback: string) {
  const { data } = await admin.from("app_settings").select("value").eq("app", app).eq("key", key).maybeSingle();
  const v = data?.value;
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// ── マップの形 ──
type Node = { id: string; text: string; children: Node[]; note?: string; collapsed?: boolean };
const newId = () => crypto.randomUUID().slice(0, 8);
function cleanNode(x: unknown, depth = 0): Node | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  const text = String(o.text ?? o.title ?? o.name ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!text) return null;
  const kids = depth < 8 && Array.isArray(o.children) ? o.children.map((c) => cleanNode(c, depth + 1)).filter(Boolean) as Node[] : [];
  const n: Node = { id: typeof o.id === "string" && /^[\w-]{1,40}$/.test(o.id) ? o.id : newId(), text, children: kids.slice(0, 60) };
  if (typeof o.note === "string" && o.note.trim()) n.note = o.note.trim().slice(0, 2000);
  if (o.collapsed === true && kids.length) n.collapsed = true;
  return n;
}
function countNodes(n: Node): number { return 1 + n.children.reduce((s, c) => s + countNodes(c), 0); }
function outline(n: Node, depth = 0): string {
  return "  ".repeat(depth) + `- [${n.id}] ${n.text}\n` + n.children.map((c) => outline(c, depth + 1)).join("");
}
function findNode(n: Node, id: string): Node | null {
  if (n.id === id) return n;
  for (const c of n.children) { const f = findNode(c, id); if (f) return f; }
  return null;
}
// 同じ親に同じ言葉の枝があれば重ねない（子は合わせる）
const key = (s: string) => s.normalize("NFKC").replace(/[\s、。・,.]/g, "").toLowerCase();
function mergeInto(parent: Node, add: Node) {
  const same = parent.children.find((c) => key(c.text) === key(add.text));
  if (!same) { parent.children.push(add); return; }
  for (const k of add.children) mergeInto(same, k);
}

// ── AI（Claude）に整理してもらう ──
async function claude(prompt: string, schema: Record<string, unknown>) {
  const k = env("ANTHROPIC_API_KEY");
  if (!k) throw new Error("ANTHROPIC_API_KEY が設定されていません");
  const model = await setting("mindmap", "model", "claude-sonnet-5-6");
  const call = async (useTool: boolean) => {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": k, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model, max_tokens: 12000,
        ...(useTool ? { tools: [{ name: "save_map", description: "整理したマインドマップを渡す", input_schema: schema }], tool_choice: { type: "auto" } } : {}),
        messages: [{ role: "user", content: useTool ? prompt + "\n\n文章では答えず、結果を save_map ツールの入力として渡してください。" : prompt + "\n\nJSONだけを返してください（前後に文章やコードブロックを付けない）。" }],
      }),
    });
    return { r, d: await r.json() };
  };
  let { r, d } = await call(true);
  if (!r.ok && /tool/i.test(d?.error?.message ?? "")) ({ r, d } = await call(false));
  if (!r.ok) throw new Error("AIの整理に失敗しました：" + (d?.error?.message ?? r.status));
  if (d.stop_reason === "max_tokens") throw new Error("話が長すぎて整理が途中で切れました。分けて話してください");
  const tool = (d.content ?? []).find((c: { type: string }) => c.type === "tool_use");
  if (tool?.input && typeof tool.input === "object" && Object.keys(tool.input).length) {
    const x: Record<string, unknown> = { ...tool.input };
    for (const [kk, v] of Object.entries(x)) if (typeof v === "string" && /^\s*[\[{]/.test(v)) { try { x[kk] = JSON.parse(v); } catch { /* そのまま */ } }
    return x;
  }
  const out = (d.content ?? []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
  const m = out.replace(/```(?:json)?/g, "").match(/\{[\s\S]*\}/);
  if (!m) throw new Error("整理した結果を読めませんでした。もう一度お試しください");
  return JSON.parse(m[0]);
}

const NODE_SCHEMA = {
  type: "object",
  properties: { text: { type: "string" }, children: { type: "array", items: { type: "object" } } },
  required: ["text"],
};

const RULES = `枝の書き方:
- 1つの枝は短い言葉（だいたい15字まで）。名詞や短い句にし、「〜について」「〜と思う」などは取る
- 話した中身にないことは足さない。言いよどみ・くり返し・「えーと」などは除く
- 音声の聞き間違いらしい言葉は、文脈から正しい言葉に直す（漢方の処方名・病院・家づくりの言葉など）
- 数字・日付・金額・人の名前は話したとおりに残す
- 同じことを言い直している所は1つにまとめる
- 迷ったことや「まだ決めていない」ことは、そう分かる言葉で残す（例：「床材は未定」）`;

async function build(text: string, hint: string) {
  if (!text.trim()) throw new Error("話した内容が空です");
  const prompt = `次は、思いついたことを声で話した文字起こし（または貼り付けた文章）です。これをマインドマップに整理してください。
${hint ? `利用者のメモ: ${hint}\n` : ""}
形:
- 中心テーマ（title）を1つ。話の全体が分かる短い言葉
- 中心から大枝を3〜7本。大枝は話のまとまりごと（話した順か、意味のまとまり）
- 大枝の下に小枝、必要ならさらに孫枝（深さは3段くらいまで、最大4段）
- 1本の枝の下は7本くらいまで。多いときはまとまりを作って分ける
${RULES}

返す形: {"title": "中心テーマ", "children": [{"text": "大枝", "children": [{"text": "小枝", "children": []}]}]}

--- 話した内容 ---
${text.slice(0, 30000)}`;
  const x = await claude(prompt, { type: "object", properties: { title: { type: "string" }, children: { type: "array", items: NODE_SCHEMA } }, required: ["title", "children"] });
  const root = cleanNode({ text: x.title || "マップ", children: x.children ?? [] });
  if (!root || !root.children.length) throw new Error("枝を作れませんでした。もう少し話してからお試しください");
  return { tree: root, count: countNodes(root) };
}

async function extend(treeIn: unknown, text: string) {
  const tree = cleanNode(treeIn);
  if (!tree) throw new Error("今のマップを読めませんでした");
  if (!text.trim()) throw new Error("話した内容が空です");
  const prompt = `次は今のマインドマップ（[ ] の中は枝の番号）と、そのあと追加で話した内容です。追加で話した内容を、今のマップのいちばん合う枝の下に足してください。
- 今ある枝は消さない・直さない。足すだけ
- 合う枝がなければ中心（番号 ${tree.id}）の下に新しい大枝として足す
- すでにある枝と同じことは足さない
- parent には、足す先の枝の番号をそのまま書く
${RULES}

返す形: {"add": [{"parent": "枝の番号", "text": "足す枝", "children": [{"text": "その下の枝", "children": []}]}]}

--- 今のマップ ---
${outline(tree).slice(0, 30000)}
--- 追加で話した内容 ---
${text.slice(0, 20000)}`;
  const x = await claude(prompt, {
    type: "object",
    properties: { add: { type: "array", items: { type: "object", properties: { parent: { type: "string" }, text: { type: "string" }, children: { type: "array", items: { type: "object" } } }, required: ["parent", "text"] } } },
    required: ["add"],
  });
  const added: string[] = [];
  for (const a of (Array.isArray(x.add) ? x.add : [])) {
    const n = cleanNode({ text: a.text, children: a.children ?? [] });
    if (!n) continue;
    const p = findNode(tree, String(a.parent ?? "")) ?? tree;
    // 新しく足す枝には、AIが付けた番号ではなく新しい番号を付け直す
    const renum = (m: Node) => { m.id = newId(); m.children.forEach(renum); };
    renum(n);
    mergeInto(p, n);
    added.push(n.id);
  }
  if (!added.length) throw new Error("足せる枝が見つかりませんでした（もう入っている内容かもしれません）");
  return { tree, added, count: countNodes(tree) };
}

// ── 文字起こし ──
async function transcribe(form: FormData) {
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) throw new Error("録音が空でした");
  if (file.size > 24 * 1024 * 1024) throw new Error("録音が長すぎます（25MBまで）。分けて話してください");
  const hint = String(form.get("hint") ?? "").slice(0, 300);
  const okey = env("OPENAI_API_KEY");
  let lastErr = "";
  if (okey) {
    const model = await setting("mindmap", "transcribe_model", await setting("minutes", "transcribe_model", "gpt-4o-transcribe"));
    const fd = new FormData();
    fd.append("file", file, file.name || "voice.m4a");
    fd.append("model", model);
    fd.append("language", "ja");
    fd.append("response_format", "json");
    if (hint) fd.append("prompt", `次の言葉が出てくることがあります: ${hint}`);
    const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${okey}` }, body: fd });
    const d = await r.json().catch(() => ({}));
    if (r.ok) return { text: String(d.text ?? "").trim(), engine: model };
    lastErr = d?.error?.message ?? String(r.status);
  }
  const gkey = env("GEMINI_API_KEY");
  if (gkey) {
    const model = await setting("minutes", "gemini_model", "gemini-3.5-flash");
    const b64 = encodeBase64(new Uint8Array(await file.arrayBuffer()));
    const mime = (file.type || "audio/mp4").split(";")[0];
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": gkey, "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ inline_data: { mime_type: mime, data: b64 } }, { text: "この音声を日本語で一字一句、文字起こししてください。要約や補足はせず、聞き取れた言葉だけを出力してください。" + (hint ? `\n次の言葉が出てくることがあります: ${hint}` : "") }] }] }),
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok) return { text: (d.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? "").join("").trim(), engine: model };
    lastErr = d?.error?.message ?? String(r.status);
  }
  throw new Error("文字起こしに失敗しました：" + (lastErr || "キーが設定されていません"));
}

// ── 保存 ──
async function list(uid: string) {
  const { data, error } = await admin.from("mv_maps").select("id, title, updated_at, tree").eq("user_id", uid).order("updated_at", { ascending: false }).limit(300);
  if (error) throw error;
  return { maps: (data ?? []).map((m) => ({ id: m.id, title: m.title, updated_at: m.updated_at, count: m.tree && (m.tree as Node).text ? countNodes(cleanNode(m.tree)!) : 0 })) };
}
async function get(uid: string, id: string) {
  const { data, error } = await admin.from("mv_maps").select("*").eq("user_id", uid).eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("マップが見つかりませんでした");
  return { map: data };
}
async function save(uid: string, b: Record<string, unknown>) {
  const tree = cleanNode(b.tree);
  if (!tree) throw new Error("マップが空です");
  const rec = { user_id: uid, title: String(b.title ?? tree.text).slice(0, 200) || tree.text, tree, transcript: String(b.transcript ?? "").slice(0, 200000), updated_at: new Date().toISOString() };
  if (b.id) {
    const { data, error } = await admin.from("mv_maps").update(rec).eq("user_id", uid).eq("id", String(b.id)).select("id, updated_at").maybeSingle();
    if (error) throw error;
    if (data) return data;
  }
  const { data, error } = await admin.from("mv_maps").insert(rec).select("id, updated_at").single();
  if (error) throw error;
  return data;
}
async function remove(uid: string, id: string) {
  const { error } = await admin.from("mv_maps").delete().eq("user_id", uid).eq("id", id);
  if (error) throw error;
  return { ok: true };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  const user = await requireUser(req);
  if (!user) return json({ error: "ログインし直してください" }, 401);
  try {
    const ct = req.headers.get("content-type") ?? "";
    if (ct.includes("multipart/form-data")) {
      const form = await req.formData();
      if (form.get("action") !== "transcribe") return json({ error: "不明な処理" }, 400);
      return json(await transcribe(form));
    }
    const b = await req.json();
    switch (b.action) {
      case "build": return json(await build(String(b.text ?? ""), String(b.hint ?? "").slice(0, 500)));
      case "extend": return json(await extend(b.tree, String(b.text ?? "")));
      case "list": return json(await list(user.id));
      case "get": return json(await get(user.id, String(b.id ?? "")));
      case "save": return json(await save(user.id, b));
      case "remove": return json(await remove(user.id, String(b.id ?? "")));
      default: return json({ error: "不明な処理" }, 400);
    }
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
