import { normalizeTripRequest } from "../src/contracts/index.ts";

function trip(id:string,name:string,stays:[string,number][],preferences:string[],daily_minutes:number) {
  const travel_days = stays.reduce((n,[,days])=>n+days,0);
  return {id,name,request:normalizeTripRequest({
    cities:stays.map(([city,days])=>({city,days})), travel_days,
    start_date:"2026-10-11", end_date:"2026-10-"+(10+travel_days),
    transportation:"公交", accommodation:"经济型酒店", preferences, daily_minutes,
  })};
}
export const holdoutCases = [
  trip("hz","杭州一日",[["杭州",1]],["园林","摄影"],420),
  trip("xa","西安两日",[["西安",2]],["人文","博物馆"],480),
  trip("shsz","沪苏两日",[["上海",1],["苏州",1]],["人文","园林"],480),
  trip("bjtj","京津三日",[["北京",2],["天津",1]],["历史","美食"],510),
];
