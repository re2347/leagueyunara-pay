const PAY_CONFIG = {
  // 顺序按实测延迟排，不是按"哪个更先进"排：
  //   SCF 香港（腾讯云函数 URL）  中位 375ms  P90 648ms  ← 主通道
  //   直连 Supabase              中位 956ms
  //   CF 兜底 Worker             中位 1911ms
  //
  // SCF 那条是腾讯云香港的函数 URL，走境外节点，绕开大陆到 Cloudflare 段的握手问题；
  // 直连 Supabase 保留为第二通道（SCF 有冷启动和免费额度，不能当唯一依赖）；
  // pay-api 那条 CF Worker 是最后一条路，慢但能通。
  endpoints: [
    "https://1476066536-elj6sayzy3.ap-hongkong.tencentscf.com",
    "https://kzqgphxrghdclkwneqyn.supabase.co/functions/v1/auth",
    "https://pay-api.re2347.ccwu.cc",
  ],
  qr: {
    alipay: "./assets/alipay-qr.png",
    wechat: "./assets/wechat-qr.png",
  },
  channelName: { alipay: "支付宝收款", wechat: "微信收款" },
  // 价格不在这里写死：站主可以在管理台调价，页面上的 ￥ 必须由 /v1/orders/stock 带回。
};

const STORAGE_KEY = "cskin.pay.order.v2";
const POLL_MS = 5000;
const TICK_MS = 1000;
/**
 * 单个端点的请求上限。原来是 5 秒，但 SCF 那条是 Web 函数，闲置后冷启动实测 3.4s，
 * 加上握手就是 3.7~4s —— 卡在 5 秒线上，偶发抖动一下就误判成"主通道不通"，
 * 白掉一次 Supabase（实测中位 766ms，比热态的 SCF 慢一倍多）。
 * 给到 10 秒：冷启动那一发留在主通道里，只有真的连不上才换线。
 * 代价是三条全挂时的最坏等待变成 3×10s，但那种情况下买家本来就要加群下单。
 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * 网络层失败（fetch 抛 TypeError / 超时被 abort）和业务失败必须分开：
 * 前者跟买家填的内容毫无关系，说「请检查填写内容」只会让人反复改那个正确的手机号，
 * 最后人走了，单也丢了。后者才值得让买家改输入。
 */
const isNetworkError = (error) =>
  error instanceof TypeError || (error && error.name === "AbortError");

const NETWORK_HINT_HTML =
  "连不上支付服务。可以先换网络（WiFi ↔ 4G、关掉代理）后重试，"
  + "或者直接下单：加 Q 群 <b>712178830</b> 或微信 <b>Re2347</b>，"
  + "说明时长（1 / 7 / 30 天），客服发收款码，付款后立刻发码。";

const $ = (selector) => document.querySelector(selector);
const state = {
  plan: "7",
  method: "alipay",
  order: null,
  code: "",
  generation: 0,
  pollTimer: null,
  tickTimer: null,
  expired: false,
  locked: false,
  stockLevels: {},
  prices: {},
};

const STOCK_LABELS = { ok: "库存充足", low: "库存不多", out: "暂时售罄" };

let toastTimer;
function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("is-visible"), 2600);
}

/** 整数分 → 「元.角分」。不能用 cents/100 的浮点结果，否则会出现 20.139999。 */
function yuan(cents) {
  const value = Number(cents);
  if (!Number.isInteger(value) || value < 0) return "--";
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}
const pad2 = (value) => String(value).padStart(2, "0");

/* ---------- 液态控件：滑动指示块 + 跟随指针的镜面高光 ---------- */

/* ---------- 状态机 ---------- */

function showStage(name) {
  for (const stage of document.querySelectorAll(".stage")) {
    stage.hidden = stage.dataset.stage !== name;
  }
}

function setPlan(plan) {
  state.plan = String(plan);
  for (const button of document.querySelectorAll("[data-plan]")) {
    const on = button.dataset.plan === state.plan;
    button.setAttribute("aria-checked", String(on));
  }
  renderStock();
}

function setMethod(method) {
  state.method = method;
  for (const button of document.querySelectorAll("[data-method]")) {
    button.setAttribute("aria-checked", String(button.dataset.method === method));
  }
  $("#pay-channel").textContent = PAY_CONFIG.channelName[method] || "收款码";
  loadQr();
}

function lock(locked) {
  // 建单之后再换套餐或换支付方式，买家很可能按新选的去付款，而订单还是旧金额，
  // 结果钱进了一个没有对应订单的金额上。
  state.locked = locked;
  for (const button of document.querySelectorAll("[data-plan],[data-method]")) button.disabled = locked;
  for (const input of document.querySelectorAll("#order-form input")) input.readOnly = locked;
  // 售罄时直接按住按钮：让人点了才告诉他「待支付订单过多」是白跑一趟。
  const soldOut = !locked && state.stockLevels[state.plan] === "out";
  $("#create-order").disabled = locked || soldOut;
  $("#create-order").textContent = locked ? "订单已生成 · 请扫码付款" : soldOut ? "当前套餐暂时售罄" : "生成支付码";
}

function renderStock() {
  const badge = $("#stock");
  const level = state.stockLevels[state.plan];
  if (!level || !STOCK_LABELS[level]) {
    badge.hidden = true;
  } else {
    badge.textContent = STOCK_LABELS[level];
    badge.dataset.level = level;
    badge.hidden = false;
  }
  lock(state.locked);
}

function setServiceState(ok) {
  const el = $("#service-state");
  if (!el) return;
  el.dataset.state = ok ? "ok" : "down";
  el.textContent = ok ? "服务正常" : "网络不通 · 请换网络或加群";
}

/**
 * 页面上的价格必须来自服务端：站主在管理台调过价之后，买家照着旧数字转账就会变成
 * 一笔没有对应订单的到账。
 *
 * 所以档位里读到之前是「—」而不是一个数字。原来这里写死的是服务端**代码**的默认价，
 * 那组数在库里被改过价之后就成了假价（1 天档代码默认 ￥5、库里 ￥2），接口连不上时
 * 页面就摆着一个错的金额让人转账。空档位 + 「连不上授权服务」那枚状态标，比一个自信
 * 的错数字诚实。
 */
function applyPrices(prices) {
  if (!prices || typeof prices !== "object") return;
  state.prices = prices;
  for (const button of document.querySelectorAll("[data-plan]")) {
    const cents = Number(prices[button.dataset.plan]);
    const label = button.querySelector("i");
    if (!label || !Number.isFinite(cents) || cents <= 0) continue;
    label.textContent = `￥${Math.round(cents / 100)}`;
  }
}

async function loadStock() {
  try {
    const response = await request("/v1/orders/stock");
    if (!response.ok) { setServiceState(false); return; }
    const result = await response.json().catch(() => ({}));
    if (!result || typeof result.stock !== "object" || result.stock === null) { setServiceState(false); return; }
    state.stockLevels = result.stock;
    applyPrices(result.prices);
    setServiceState(true);
    renderStock();
  } catch {
    // 拿不到档位就什么都不显示——宁可少一个提示，也不要摆一个假的「充足」骗人。
    setServiceState(false);
  }
}

function clearTimers() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  if (state.tickTimer) clearInterval(state.tickTimer);
  state.pollTimer = null;
  state.tickTimer = null;
}

function reset() {
  clearTimers();
  // 弹层还开着就被重开一张单：上一份按「未确认」结掉，它那条 createOrder 会自己在
  // await 之后因为 generation 变了而退出。
  abortNotice();
  state.order = null;
  state.code = "";
  state.expired = false;
  state.generation += 1;
  forget();
}

/* ---------- 会话恢复：刷新后必须还能取回买家扫的那张码 ---------- */

function remember(order) {
  try { window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(order)); } catch { /* 隐私模式只是失去恢复能力 */ }
}
function recall() {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const order = JSON.parse(raw);
    if (!order || typeof order.orderId !== "string" || typeof order.orderToken !== "string") return null;
    if (Number(order.expiresAt) * 1000 < Date.now()) return null;
    return order;
  } catch { return null; }
}
function forget() {
  try { window.sessionStorage.removeItem(STORAGE_KEY); } catch { /* 忽略 */ }
}

/* ---------- 倒计时 ---------- */

function renderTimer(order) {
  const now = Math.floor(Date.now() / 1000);
  const total = Math.max(1, Number(order.expiresAt) - Number(order.createdAt || order.expiresAt - 120));
  const remain = Math.max(0, Number(order.expiresAt) - now);
  $("#timer-clock").textContent = `${pad2(Math.floor(remain / 60))}:${pad2(remain % 60)}`;
  $("#timer-fill").style.setProperty("--left", String(remain / total));
  $("#timer-state").textContent = remain === 0 ? "已过期" : "等待支付";
  $("#timer-state").closest(".countdown").dataset.expired = remain === 0 ? "true" : "false";
  return remain;
}

function startTimer(order) {
  if (state.tickTimer) clearInterval(state.tickTimer);
  if (renderTimer(order) === 0) { expire(); return; }
  state.tickTimer = setInterval(() => {
    if (renderTimer(order) === 0) { clearInterval(state.tickTimer); state.tickTimer = null; expire(); }
  }, TICK_MS);
}

/**
 * 倒计时归零就本地判过期，不等下一次轮询：轮询间隔 5 秒且网络抖动时更久，
 * 买家完全可能对着一个已经作废的二维码继续付款。
 */
function expire() {
  clearTimers();
  state.expired = true;
  forget();
  lock(false);
  showStage("expired");
}

/* ---------- 收款码 ---------- */

function loadQr() {
  const image = $("#qr-image");
  const fallback = $("#qr-fallback");
  const source = PAY_CONFIG.qr[state.method];
  if (!source) return;
  // 切换渠道时先收起上一张码：不能让买家在新图解码完成前对着另一个渠道的码扫码。
  image.hidden = true;
  fallback.hidden = true;
  image.src = source;
  if (image.complete && image.naturalWidth > 0) image.hidden = false;
}

/* ---------- 与授权服务通信 ---------- */

/** 记住上次成功的端点下标，后续轮询优先用它，避免每次都在两个域名之间来回探。 */
let activeEndpoint = 0;

/**
 * 带端点故障转移的请求。
 *
 * 只在「网络层失败」和「5xx」时换下一个端点：4xx 是业务结论（套餐非法、订单不存在），
 * 换端点只会拿到同一个答案，白花一次跨境请求。
 */
async function request(path, init) {
  const endpoints = PAY_CONFIG.endpoints;
  let lastError = null;
  // 只要有一个端点是「网络层失败」，最终就按网络问题报：
  // 混合故障（A 断网 + B 返回 5xx）时，真相是"连不上"，不是"你填错了"。
  let networkError = null;
  for (let attempt = 0; attempt < endpoints.length; attempt += 1) {
    const index = (activeEndpoint + attempt) % endpoints.length;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(endpoints[index] + path, {
        ...init,
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
      if (response.status >= 500 && attempt < endpoints.length - 1) {
        lastError = new Error("订单服务暂不可用");
        continue;
      }
      activeEndpoint = index;
      return response;
    } catch (error) {
      clearTimeout(timer);
      if (!networkError) networkError = error;
      lastError = error;
    }
  }
  throw networkError || lastError || new Error("订单服务暂不可用");
}

function readForm() {
  const contact = $("#contact").value.trim();
  const password = $("#password").value;
  const confirm = $("#password2").value;
  const email = /^[^\s@,;:]+@[^\s@,;:]+\.[^\s@,;:]{2,}$/.test(contact) && contact.length <= 200;
  const phone = /^1[3-9]\d{9}$/.test(contact.replace(/[^\d]/g, "").replace(/^86/, ""));
  if (!email && !phone) return { error: "请填写可用的邮箱或 11 位手机号" };
  if (password.length < 4 || password.length > 64) return { error: "查询密码需要 4–64 位" };
  if (password !== confirm) return { error: "两次输入的查询密码不一致" };
  return { contact, password };
}

async function createOrder() {
  if (state.locked) return;
  const values = readForm();
  const hint = $("#form-hint");
  if (values.error) {
    hint.textContent = values.error;
    hint.classList.add("is-error");
    toast(values.error);
    return;
  }
  hint.classList.remove("is-error");
  hint.textContent = "正在分配订单金额尾数…";
  reset();
  lock(true);
  const generation = state.generation;
  try {
    const response = await request("/v1/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planDays: Number(state.plan), paymentMethod: state.method, contact: values.contact, queryPassword: values.password }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      // 429 是限流、503 是尾数池被占满，两者都跟买家填的内容无关，
      // 再让他「检查联系方式与密码」只会诱导人反复改本来正确的东西。
      const later = response.status === 429 || response.status === 503;
      const error = new Error(result?.error?.message || (later ? "订单服务繁忙" : "订单服务暂不可用"));
      error.later = later;
      throw error;
    }
    if (generation !== state.generation) return;
    state.order = result;
    remember(result);
    // 先读完「付款前确认」再进支付页：没确认之前收款码根本不出现在屏幕上，
    // 也就不存在"扫了一张没读过的码"。倒计时在确认之后才启动，不会有人
    // 对着一个读不到的页面白耗秒数（服务端 expiresAt 是绝对时间，不受这里影响）。
    const confirmed = await openPaymentNotice(result);
    if (!confirmed || generation !== state.generation) return;
    showOrder(result);
    poll(generation);
  } catch (error) {
    if (generation !== state.generation) return;
    lock(false);
    hint.classList.add("is-error");
    if (isNetworkError(error)) {
      // 网络不通跟买家填了什么完全无关，必须给出能继续往下走的路，
      // 而不是让他对着一个只会说「请检查填写内容」的死页面。
      hint.innerHTML = NETWORK_HINT_HTML;
      toast("连不上支付服务，可加群直接下单");
      return;
    }
    hint.textContent = error.later ? `${error.message}，请稍等几分钟再试一次` : `${error.message}，请检查填写内容`;
    toast(error.later ? "稍等几分钟再试，填写内容不用改" : error.message);
  }
}

function showOrder(order) {
  const amount = `￥${yuan(order.amountCents)}`;
  $("#pay-amount").textContent = amount;
  $("#mustpay").textContent = `务必付款 ${amount}，否则无法自动到账`;
  $("#pay-channel").textContent = PAY_CONFIG.channelName[order.paymentMethod] || "收款码";
  loadQr();
  showStage("pay");
  startTimer(order);
}

/* ---------- 付款前确认：小数点那一段必须读到才能进支付页 ---------- */

/**
 * 建单成功后、进支付页之前弹出的「付款前确认」。
 *
 * 为什么必须弹：自动对账按整数分**精确**匹配（`pay/index.ts` 的
 * `.eq("amount_cents", amountCents)`），买家把 ￥20.13 付成 ￥20.00，就没有任何一张
 * 订单能认领这笔到账，结论正好是「付了钱不出码」。所以小数点这一行必须在他扫码之前读到。
 *
 * 尾数怎么来的（决定文案口径）：`pickUnusedAmount` 从 ORDER_TAIL_MIN 往上遍历，
 * 返回第一个没被占用的尾数 —— 是**按订单顺序**分配的最小空闲档，不是随机数。
 * 所以这里说「按订单顺序多加的」，不说「随机」，也不写死「一毛」（实际是 .10～.99）。
 *
 * 为什么排在建单之后：尾数是服务端分配的，点「生成支付码」之前页面不知道金额，
 * 提前弹只能说含糊话；现在弹层里摆的是本单真实金额，买家照抄即可，不需要自己加。
 *
 * 倒数 NOTICE_SECONDS 秒期间不给任何关闭路径：点遮罩不关、ESC 不关、按钮 disabled，
 * 只有「我已知晓」把流程推进到原来的支付页。
 */
const NOTICE_SECONDS = 3;
const notice = { timer: null, resolve: null, onKeydown: null };

function setNoticeReady(ready) {
  const box = $("#pay-notice");
  const confirmButton = $("#notice-confirm");
  box.dataset.ready = ready ? "true" : "false";
  confirmButton.disabled = !ready;
  for (const hint of box.querySelectorAll("[data-notice-wait]")) hint.hidden = ready;
  for (const hint of box.querySelectorAll("[data-notice-ready]")) hint.hidden = !ready;
}

function stopNoticeCountdown() {
  if (notice.timer) clearInterval(notice.timer);
  notice.timer = null;
}

/** 结账：收起弹层、摘掉键盘钩子、把 Promise 结掉，避免多次弹层叠出多个监听。 */
function settleNotice(confirmed) {
  const box = $("#pay-notice");
  stopNoticeCountdown();
  box.hidden = true;
  box.removeAttribute("data-ready");
  if (notice.onKeydown) {
    document.removeEventListener("keydown", notice.onKeydown, true);
    notice.onKeydown = null;
  }
  document.body.style.removeProperty("overflow");
  const release = notice.resolve;
  notice.resolve = null;
  if (release) release(confirmed);
}

/**
 * 弹出确认，Promise 在买家点「我已知晓」时 resolve(true)。
 *
 * 只有生成支付码这一条路会调它；刷新恢复（recall）不弹 —— 那一单他刚刚已经确认过，
 * 再拦一道只会把一个正在扫码的人打断。
 */
function openPaymentNotice(order) {
  return new Promise((resolve) => {
    const box = $("#pay-notice");
    const confirmButton = $("#notice-confirm");
    if (!box || !confirmButton) { resolve(true); return; }

    // 同时只允许存在一份弹层：上一份还开着就先按未确认结掉。
    if (notice.resolve) settleNotice(false);
    notice.resolve = resolve;

    // 金额拆成「元 / 小数」两段：小数用另一档颜色放大，逼视线落在小数点上。
    const text = yuan(Number(order.amountCents));
    const dot = text.lastIndexOf(".");
    $("[data-notice-yuan]").textContent = text.slice(0, dot);
    $("[data-notice-tail]").textContent = text.slice(dot);
    // 「只付整数那一版」的金额：拿它跟真实金额摆在一起对比 —— ￥20.00 不发货、￥20.13 才发货，
    // 比解释尾数怎么分配有效得多。
    $("[data-notice-round]").textContent = `${text.slice(0, dot)}.00`;

    // 时长单点定义：CSS 的进度条读这个变量，改 NOTICE_SECONDS 不会出现两边不同步。
    box.style.setProperty("--notice-sec", `${NOTICE_SECONDS}s`);
    $("#notice-count").textContent = String(NOTICE_SECONDS);
    setNoticeReady(false);
    box.hidden = false;
    document.body.style.overflow = "hidden";
    const card = box.querySelector(".notice__card");
    if (card) card.focus();

    let left = NOTICE_SECONDS;
    notice.timer = setInterval(() => {
      left -= 1;
      const label = $("#notice-count");
      if (label) label.textContent = String(Math.max(0, left));
      if (left <= 0) {
        stopNoticeCountdown();
        setNoticeReady(true);
        confirmButton.focus();
      }
    }, 1000);

    // 倒数期间连 ESC 也不给关：这条路径存在的意义就是「必须读完」。
    // 焦点锁在卡片里，Tab 摸不到被遮住的取货凭证表单。
    notice.onKeydown = (event) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); return; }
      if (event.key !== "Tab" || !card) return;
      const focusable = [card, ...card.querySelectorAll("button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])")]
        .filter((node) => !node.hidden && node.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === card)) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    };
    document.addEventListener("keydown", notice.onKeydown, true);
  });
}

/** 关掉弹层并作废这次等待（买家改套餐 / 重新生成 / 订单超时都用得到）。 */
function abortNotice() {
  if (notice.resolve) settleNotice(false);
}

async function poll(generation) {
  if (generation !== state.generation || !state.order || state.expired) return;
  try {
    const path = `/v1/orders/${encodeURIComponent(state.order.orderId)}?token=${encodeURIComponent(state.order.orderToken)}`;
    const response = await request(path);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result?.error?.message || "订单状态暂不可用");
    if (generation !== state.generation) return;
    if (result.code) {
      clearTimers();
      state.code = result.code;
      $("#delivery-code").textContent = result.code;
      forget();
      showStage("done");
      return;
    }
    if (result.status === "delivered") {
      // 领取令牌已被用过（多半是刷新页面后重复领取）：卡密改由查订单视图凭联系方式取回。
      clearTimers();
      forget();
      toast("本单领取链接已使用，请到查订单页取回");
      // 三个视图现在同页（index.html 的 .view），改走 hash 让 shell 路由过去，
      // 不再整页刷新——刷新会把已加载的价目与库存重新拉一遍，用户会看到一次闪白。
      window.location.hash = `#query?contact=${encodeURIComponent(state.order.contact || "")}`;
      return;
    }
    if (result.status === "expired") { expire(); return; }
    if (result.status === "processing") {
      $("#timer-state").textContent = "核验支付中";
      if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
    }
  } catch {
    // 继续轮询：一次网络抖动不能把订单令牌丢掉。
  }
  if (generation === state.generation && state.order && !state.expired) {
    state.pollTimer = setTimeout(() => poll(generation), POLL_MS);
  }
}

/** 回到第一步。必须把提示文案复位，否则回去看到的还是「正在分配订单尾数…」。 */
function backToSetup() {
  reset();
  lock(false);
  const hint = $("#form-hint");
  hint.textContent = "密码不可逆保存，忘记只能凭付款记录联系售后。";
  hint.classList.remove("is-error");
  showStage("setup");
}

/* ---------- 装配 ---------- */

document.querySelectorAll("[data-plan]").forEach((button) => button.addEventListener("click", () => { if (!state.locked) setPlan(button.dataset.plan); }));
document.querySelectorAll("[data-method]").forEach((button) => button.addEventListener("click", () => { if (!state.locked) setMethod(button.dataset.method); }));
$("#order-form").addEventListener("submit", (event) => { event.preventDefault(); createOrder(); });
// 「我已知晓」：倒数结束前按钮是 disabled，这里再挡一次，防止有人用脚本把 disabled 摘掉后抢跑。
$("#notice-confirm").addEventListener("click", () => { if (!$("#notice-confirm").disabled) settleNotice(true); });
$("#restart").addEventListener("click", backToSetup);
$("#retry").addEventListener("click", backToSetup);
$("#copy-code").addEventListener("click", async () => {
  if (!state.code) return;
  try {
    await navigator.clipboard.writeText(state.code);
    toast("激活码已复制");
  } catch {
    toast("请长按激活码手动复制");
  }
});
$("#qr-image").addEventListener("load", () => { $("#qr-image").hidden = false; });
$("#qr-image").addEventListener("error", () => {
  $("#qr-image").hidden = true;
  $("#qr-fallback").hidden = false;
});

setPlan(new URLSearchParams(window.location.search).get("plan") || "7");
setMethod("alipay");
loadStock();
// 尾数池只有 90 格且 2 分钟回收一次，档位会变得很快；但已经在付款的人不需要再看库存。
setInterval(() => { if (!state.locked) loadStock(); }, 30_000);

const restored = recall();
if (restored) {
  state.order = restored;
  setPlan(restored.planDays || state.plan);
  setMethod(restored.paymentMethod || state.method);
  $("#contact").value = restored.contact || "";
  lock(true);
  showOrder(restored);
  $("#timer-state").textContent = "继续等待支付";
  poll(state.generation);
}
