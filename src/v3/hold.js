// 慢网络下首屏让走势图先走：思源宋体第 0 片（约 170KB）和行情卡头像等走势图画出来（LifeChart 的 onReady）再下载，
// 和背景舆图的 armed 一个道理。慢 4G 实测：主程序早挂载了约 0.85 秒，马上去拉这片字和头像，跟 ECharts（约 210KB）
// 抢同一条带宽，走势图反而晚出 0.7 秒左右。快网络不受影响，什么都不等。
// 「慢」：省流量、浏览器报 2G / 3G；Firefox / Safari 没有这个接口，就看主程序开始执行时页面已经等了多久。
import { useSyncExternalStore } from "react";

const SLOW_START_MS = 2500; // 4G 约 1.6 秒走到这里，慢 4G 约 3.3 秒
const net = typeof navigator !== "undefined" ? navigator.connection : null;
let held = typeof document !== "undefined" && !!(net?.saveData || /(^|-)(2g|3g)$/.test(net?.effectiveType ?? "") || performance.now() > SLOW_START_MS);
const subscribers = new Set();

// 宋体：app.css 里 :root[data-hold-serif] 把 --font-serif 换成不含 HMS Serif 的字体栈，浏览器就不会去下载那片字。
if (held) document.documentElement.toggleAttribute("data-hold-serif", true);

/** 放行：走势图画好了、离开了走势页，或者兜底时间到了（走势图一直没出来也不能让字和头像一直等）。 */
export function release() {
  if (!held) return;
  held = false;
  document.documentElement.removeAttribute("data-hold-serif");
  subscribers.forEach((fn) => fn());
}
if (held) setTimeout(release, 10000);

/** 头像组件用：还在等时显示骨架。 */
export const useHeld = () => useSyncExternalStore((fn) => (subscribers.add(fn), () => subscribers.delete(fn)), () => held, () => false);
