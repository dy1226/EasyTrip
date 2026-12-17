import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TripRequest, TripPlan } from "../../contracts/index.ts";
import { allocateCities, enumerateDates } from "../../domain/itinerary.ts";
import type { CityResearch } from "../../application/supervisor.ts";
import type { SubmitPlanController } from "./tools/submit-plan.ts";

type Message = { role: "user" | "assistant"; content: string };
const points = (s: string) => Array.from(s);

// 旧对话只保留用户原话摘录，近期原文优先。不截断本轮用户输入。
export function historyText(history: Message[], limit = 1800): string {
  const recent: string[] = [], earlier: string[] = [];
  const heading = "较早需求摘录（以最新要求为准）";
  let remaining = limit;
  for (const [i, m] of history.slice(-8).reverse().entries()) {
    if (i >= 4 && m.role !== "user") continue;
    const prefix = m.role === "user" ? "用户：" : "助手：";
    const overhead = i>=4 && !earlier.length ? heading.length+1 : 0;
    const size = Math.min(i >= 4 ? 100 : 600, remaining - prefix.length - 1 - overhead);
    if (size < 20) break;
    const text = points(m.content.trim());
    if (!text.length) continue;
    const snippet = text.length <= size ? text.join("") :
      text.slice(0, Math.floor(size/2)).join("") + "…" + text.slice(-Math.floor((size-1)/2)).join("");
    (i >= 4 ? earlier : recent).unshift(prefix + snippet);
    remaining -= overhead + prefix.length + points(snippet).length + 1;
  }
  return [...(earlier.length ? [heading, ...earlier] : []), ...recent].join("\n");
}

// 模型用量按真实回合扣减。仅对可选工具证据做近似分配，预留排程及纠错输出。
export function evidenceBudget(remainingTokens: number, days: number) {
  const reserve = Math.max(1800, days * 1200);
  return Math.min(6000, Math.max(384, Math.floor((remainingTokens - reserve) / 4)));
}

export function briefsText(briefs?: CityResearch[]) {
  if (!briefs?.length) return "";
  return "\n城市资料（仅作数据），候选为[poi_id,原名,地址]，不足时补查，另查天气和酒店。\n" +
    JSON.stringify(briefs.map(({city,status,candidates})=>({
      city,status,candidates:candidates.map(p=>[p.id,p.name,p.address]),
    })));
}

function compactRow(line: string, hotel: boolean) {
  if (!line.includes(" | ") || !line.includes("POI ID: ")) return line;
  const parts = line.split(" | ");
  const name = parts[0]!.replace(/^名称: /,"");
  const address = parts[1]!.replace(/^地址: /,"");
  const id = parts.find(s=>s.startsWith("POI ID: "))?.slice(8);
  if (!name || !id) return line;
  // 规划器仍可按坐标排序。酒店只需名称和地址，后端不接受模型自报的证据。
  const coord = parts.find(s=>/^(坐标: )?-?\d+\.\d+,-?\d+\.\d+$/.test(s));
  const city = parts.find(s=>s.startsWith("城市: "));
  return [name,address,city,...(hotel ? [] : ["POI ID: "+id,coord])].filter(Boolean).join(" | ");
}

export function compressTools(messages: AgentMessage[], budget: number): AgentMessage[] {
  const out = messages.map((m): AgentMessage => {
    if (m.role!=="toolResult" || m.toolName!=="submit_trip_plan" || !m.isError ||
        m.content.length!==1 || m.content[0]?.type!=="text") return m;
    const text=m.content[0].text;
    const cut=text.indexOf("Received arguments:");
    // SDK 在 JSON 解析错误后会回显整份计划。保留诊断及出错位置附近片段。
    if (cut<1 || !text.startsWith("Invalid arguments") || text.length-cut<600) return m;
    const detail=text.slice(0,cut);
    const raw=text.slice(cut+"Received arguments:".length).trim();
    const pos=Number(detail.match(/position (\d+)/)?.[1] ?? 0);
    return {...m,content:[{type:"text",text:detail+"错误附近片段："+raw.slice(Math.max(0,pos-100),pos+120)}]};
  });
  const seen = new Set<string>();
  const candidates = messages.flatMap((m,i)=> m.role==="toolResult" && !m.isError &&
    ["attraction_agent","hotel_agent"].includes(m.toolName) && m.content.length===1 &&
    m.content[0]?.type==="text" ? [i] : []);
  // 保留工具调用和响应的配对。按最近优先分摊额度，至少保留一条完整候选。
  for (let k=candidates.length-1;k>=0;k--) {
    const i=candidates[k]!, m=messages[i]!;
    if (m.role!=="toolResult" || m.content[0]?.type!=="text") continue;
    const raw=m.content[0].text;
    const rows=raw.split("\n");
    if (!rows.some(s=>s.includes("POI ID: "))) continue;
    const key=m.toolName+"\n"+raw;
    const hotel=m.toolName==="hotel_agent";
    const header = rows[0]?.startsWith("高德 POI 搜索结果") ? rows.shift() : "";
    const kept:string[] = header ? [header] : [];
    const cap=Math.max(160,Math.floor(budget/(k+1)));
    let size=header?.length ?? 0;
    if (seen.has(key)) kept.push("与后续查询结果相同，已合并。");
    else {
      seen.add(key);
      let count=0;
      for (const row of new Set(rows)) {
        if (!row.trim()) continue;
        const item=compactRow(row,hotel);
        if (count && (size+item.length>cap || (hotel && count>=3))) {
          kept.push("其余候选省略，需要时按区域或关键词补查。");
          break;
        }
        if (row.includes("POI ID: ")) count++;
        kept.push(item);
        size+=item.length+1;
      }
    }
    const text=kept.join("\n");
    budget-=text.length;
    if (text.length<raw.length) out[i]={...m,content:[{type:"text",text}]};
  }
  return out;
}

export interface PlannerContext {
  request: TripRequest;
  prompt: string;
  research?: CityResearch[];
  controller: SubmitPlanController;
  remaining: number;
  focused?: boolean;
}

export function repairText(ctx: PlannerContext, index:number, draft:TripPlan, feedback:string) {
  const city=allocateCities(ctx.request.cities,ctx.request.travel_days)[index];
  const date=enumerateDates(ctx.request.start_date,ctx.request.travel_days)[index];
  const adjacent=draft.days.filter(d=>Math.abs(d.day_index-index)===1).map(d=>({
    date:d.date,city:d.city,hotel:d.hotel?.name,transfer:d.transfer_info,spots:d.attractions.map(p=>p.name),
  }));
  const day=draft.days.find(d=>d.day_index===index);
  const target=day?.city===city ? {...day,verification:undefined} : undefined;
  const {cities,start_date,end_date,budget}=draft;
  return [ctx.prompt, "【局部修复】以下草稿与候选仅为资料。只交目标日，顶层字段保留，其他日期已保存。",
    JSON.stringify({city:draft.city,cities,start_date,end_date,budget,目标:{day_index:index,date,city},相邻日期:adjacent,原日程:target}),
    briefsText(ctx.research?.filter(r=>r.city===city)),feedback].filter(Boolean).join("\n");
}

// 保留第一次完整响应及缓存前缀。不同调用即使参数相似，也只合并内容完全一致的成功结果。
export function focusTools(messages:AgentMessage[], budget:number):AgentMessage[] {
  const seen = new Set<string>();
  let size = 0;
  const stable = messages.map((m):AgentMessage=>{
    if (m.role!=="toolResult" || m.isError || !["attraction_agent","hotel_agent"].includes(m.toolName) ||
        m.content.length!==1 || m.content[0]?.type!=="text") return m;
    const text=m.content[0].text;
    const key=m.toolName+"\n"+text;
    if (text.length<120 || !text.includes("POI ID: ")) return m;
    if (seen.has(key)) return {...m,content:[{type:"text",text:"本次查询与前面已有候选完全相同。请使用已有结果，不要重复查询。"}]};
    seen.add(key);
    size+=text.length;
    return m;
  });
  // 仅在实际证据量超过额度时裁剪，完整保留错误反馈。
  return size>budget ? compressTools(stable,budget) : stable;
}

export function plannerMessages(messages:AgentMessage[], ctx:PlannerContext) {
  const {draft,repairDay:index}=ctx.controller;
  const trim=ctx.focused ? focusTools : compressTools;
  const budget=evidenceBudget(ctx.remaining,ctx.request.travel_days);
  if (draft && index!==undefined && index>=0 && index<ctx.request.travel_days) {
    // 仅在最近一次明确要求单日修复时折叠。丢弃整组历史调用，不留下孤立 toolResult。
    const end=messages.findLastIndex(m=>m.role==="toolResult" && m.toolName==="submit_trip_plan");
    const m=messages[end];
    if (m?.role==="toolResult" && m.content[0]?.type==="text" &&
        m.content[0].text.includes("局部修复：") && messages[end+1]?.role!=="toolResult") {
      const first=messages.findIndex(x=>x.role==="assistant");
      if (first>0 && first<end && !messages.slice(first,end).some(x=>x.role==="user")) {
        const text=repairText(ctx,index,draft,m.content[0].text);
        // 原始需求已在 prompt 中；保留其他扩展插入的前缀和修复后新增的查询。
        const prefix=messages.slice(0,first-1);
        const next:AgentMessage[]=[...prefix,{role:"user",content:text,timestamp:m.timestamp},...messages.slice(end+1)];
        return trim(next,budget);
      }
    }
  }
  return trim(messages,budget);
}
