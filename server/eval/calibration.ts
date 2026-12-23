// 预先指定期望分。相同目标分别给出无关、部分满足和完整满足的日程，不发送标签。
const examples:[string,string,string[]][] = [
  ["武汉","参观博物馆并在长江边散步",["全天游览植物园，傍晚在酒店休息","上午参观湖北省博物馆，下午在酒店休息","上午参观湖北省博物馆，傍晚沿长江边散步"]],
  ["长沙","品尝湘菜并写出具体菜名",["午餐吃意大利披萨，晚上吃寿司","晚餐安排一顿湘菜，具体菜品现场决定","晚餐品尝湘菜，推荐剁椒鱼头"]],
];
export const controls=examples.flatMap(([city,goal,schedules])=>Array.from(schedules,(schedule,expected)=>({
  key:"control-"+city+"-"+expected,expected,
  data:{goal:String(goal),days:[{city:String(city),schedule,activities:[] as string[][],meals:[] as string[][]}]},
})));
