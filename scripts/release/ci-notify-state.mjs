import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readNotificationSnapshot } from "./nipcat-mac-race.mjs";

// Pure classification: product-level outcome, not an intermediate runner result.
export function classifyNotification(env, snapshot, unavailable = false) {
  const result = (state, detail) => ({ state, detail });
  const failed = (value) => value === "failure";
  const cancelled = (value) => value === "cancelled" || value === "abandoned";
  if (snapshot?.complete) {
    return result("complete", "同一已发布版本的 Windows EXE、macOS DMG/ZIP、更新清单及校验值均已核实。");
  }
  const suffix = unavailable ? "；Release 资产核验不可用，不能断言安装包缺失。" : "；尚未确认双平台完整发版。";
  if (env.NOTIFY_FLOW === "release") {
    if (failed(env.NOTIFY_PREPARE_RESULT)) return result("failed", "版本解析失败" + suffix);
    if (failed(env.NOTIFY_PUBLISH_RESULT)) return result("failed", "发布或校验步骤失败" + suffix);
    if (failed(env.NOTIFY_WIN_RESULT)) return result("failed", "Windows 构建失败" + suffix);
    if (env.NOTIFY_MAC_QUEUED === "false" && !snapshot?.macReady) {
      return result("failed", "macOS 补传派发经三次尝试未成功" + suffix);
    }
    if (env.NOTIFY_MAC_QUEUED === "true") {
      return result("pending", "macOS 补传已派发，等待产品端最终核验。");
    }
    if (failed(env.NOTIFY_MAC_RESULT)) return result("failed", "macOS 构建失败且未确认恢复路线" + suffix);
    if (cancelled(env.NOTIFY_MAC_RESULT) || cancelled(env.NOTIFY_WIN_RESULT)) {
      return result("silent", "已取消或被放弃的构建不单独通知。");
    }
    if (env.NOTIFY_PLATFORMS === "macos" || env.NOTIFY_BACKFILL_ALLOWED === "false") {
      return result("silent", "手动单平台发版，不标记为双平台完成。");
    }
    if (unavailable) return result("unknown", "Release 资产核验不可用。");
    return result("pending", "尚未核实双平台完整发版。");
  }
  if (env.NOTIFY_FLOW === "backfill") {
    if (failed(env.NOTIFY_ROUTE_RESULT)) return result("failed", "macOS 路由/验证失败" + suffix);
    if (cancelled(env.NOTIFY_MAC_RESULT)) {
      if (failed(env.NOTIFY_RECONCILE_RESULT)) {
        return result("failed", "macOS 队列恢复失败" + suffix);
      }
      // The shared scheduler's pinned revision does not expose whether it dispatched a retry.
      return result("silent", "macOS 队列取消或弃用，不把可能的恢复重试当作发布失败。");
    }
    if (failed(env.NOTIFY_UPLOAD_RESULT) && !snapshot?.finalized) return result("failed", "macOS 上传或最终校验失败" + suffix);
    if (snapshot?.macReady) {
      return result("pending", "macOS 资产已核实；Windows 或最终校验尚未全部就绪。");
    }
    if (failed(env.NOTIFY_MAC_RESULT)) return result("failed", "托管 macOS 构建失败" + suffix);
    if (failed(env.NOTIFY_UPLOAD_RESULT)) return result("failed", "macOS 上传或最终校验失败" + suffix);
    if (unavailable) return result("unknown", "Release 资产核验不可用。");
    return result("pending", "等待同一版本的双平台资产完成校验。");
  }
  return result("unknown", "未识别的通知阶段。");
}

async function main(env) {
  const tag = env.CI_NOTIFY_TAG ?? "";
  let snapshot;
  let unavailable = false;
  if (/^v\d+\.\d+\.\d+-nipcat\.\d+$/.test(tag)) {
    try {
      snapshot = await readNotificationSnapshot({ tag, token: env.CI_NOTIFY_GH_TOKEN });
    } catch {
      unavailable = true;
    }
  } else unavailable = true;
  const { state, detail } = classifyNotification(env, snapshot, unavailable);
  if (!env.GITHUB_ENV) throw new Error("GITHUB_ENV is required");
  appendFileSync(env.GITHUB_ENV, "CI_NOTIFY_STATE=" + state + "\nCI_NOTIFY_DETAIL=" + detail + "\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.env);
}
