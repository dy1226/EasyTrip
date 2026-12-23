import { normalizeTripRequest } from "../src/contracts/index.ts";

type Spec = [string,string,string,string,number,number?];
// 城市后的一位数字为停留天数。每个请求带一条可从行程文本检查的偏好。
function build([id,stays,theme,goal,daily_minutes,budget_limit]:Spec) {
  const cities=stays.split(" ").map(x=>({city:x.slice(0,-1),days:Number(x.at(-1))}));
  const travel_days=cities.reduce((n,c)=>n+c.days,0);
  const request=normalizeTripRequest({
    cities,travel_days,start_date:"2026-11-10",end_date:"2026-11-"+(9+travel_days),
    transportation:"公交",accommodation:"经济型酒店",preferences:[theme],
    daily_minutes,budget_limit,free_text_input:goal,
  });
  return {id,name:stays+" "+theme,request};
}

export const development:ReturnType<typeof build>[] = ([
  ["d01","北京1","古建筑","至少安排一处古建筑",420,850],
  ["d02","上海2","亲子","安排适合儿童的室内展览",360],
  ["d03","杭州2","湖景","安排一次湖边散步",450,1600],
  ["d04","广州1","美食","推荐一次广式早茶",390],
  ["d05","天津2","建筑","至少安排一次历史街区漫步",420],
  ["d06","秦皇岛1","海边","安排海边看日出的活动",360],
  ["d07","成都2","川菜","安排一次不辣的川菜体验",440,1400],
  ["d08","重庆2","夜景","至少安排一次夜景观赏",450],
  ["d09","苏州1","园林","优先古典园林",300,600],
  ["d10","西安3","历史","安排一次博物馆参观",480,2100],
  ["d11","无锡2","公园","安排一次公园散步",390],
  ["d12","都江堰1","水利","安排水利工程相关景点",450],
  ["d13","苏州2 上海1","人文","两座城市各安排历史景点",540],
  ["d14","杭州1 上海2","美术馆","安排至少一次美术展览",510,2800],
  ["d15","北京1 天津1 北京1","历史","北京两天的景点不重复",540],
  ["d16","广州3","博物馆","每日至少安排一项室内活动",480],
] satisfies Spec[]).map(build);

// 留出城市不得出现在开发集或原八例中。两轮使用同一请求，不按模型表现更换用例。
export const holdout = ([
  ["h01","南京1","历史","安排一处明代历史遗迹",450,900],
  ["h02","武汉2","博物馆","至少安排一处博物馆参观",480],
  ["h03","青岛1","海滨","安排一次海边散步",360],
  ["h04","长沙2","美食","安排一次湘菜体验并写出菜名",480,1600],
  ["h05","厦门2","海岛","安排一次海岛游览",450],
  ["h06","昆明1","花卉","至少安排一个可以赏花的地点",420,850],
  ["h07","南京2 扬州1","园林","扬州安排一处古典园林",540],
  ["h08","厦门1 泉州2","古建筑","泉州安排至少一座古寺",510,2800],
] satisfies Spec[]).map(build);

export function selectSuite(legacy:typeof holdout) {
  const flag=process.argv.find(a=>a.startsWith("--suite="));
  if (!flag) return;
  if (!process.env.EVAL_BATCH || process.argv.some(a=>["--holdout","--context","--focused"].includes(a)))
    throw Error("请为独立套件设置 EVAL_BATCH，不可与其他实验混用");
  if (flag==="--suite=dev") return [...legacy,...development];
  if (flag==="--suite=test") return holdout;
  throw Error("请选择 --suite=dev 或 --suite=test");
}
