import { mountShell, openAccount } from "../ui/shell.js";
import { jmApi } from "../api/JmcomicApi.js";
import { authSession } from "../auth/AuthSession.js";
import { showToast } from "../ui/toast.js";
import { renderPageError } from "../ui/states.js";

const escapeHtml = (value) => String(value ?? "").replace(/[&<>'"]/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
})[char]);

const plainText = (value) => {
    const template = document.createElement("template");
    template.innerHTML = String(value ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/div\s*>/gi, "\n");
    // Notices arrive as <br>/<div> soup; keep one line per sentence, without the blank spacers.
    return (template.content.textContent || "").split("\n").map((line) => line.trim()).filter(Boolean).join("\n");
};

const asList = (value) => Array.isArray(value) ? value : [];
const isRead = (value) => value === true || value === 1 || value === "1" || value === "true";

export class MessagesPage {
    trackingPage = 1;
    trackingItems = [];
    trackingTotal = 0;
    requestVersion = 0;
    trackingRequest = null;
    accountKey = null;
    notificationsLoaded = false;
    trackingLoaded = false;

    async init() {
        mountShell();
        this.status = document.querySelector(".message-status");
        this.notificationList = document.querySelector(".notification-list");
        this.trackingList = document.querySelector(".tracking-list");
        this.moreButton = document.querySelector(".tracking-more");
        this.bindEvents();
        window.addEventListener("jm-auth-change", () => {
            const key = authSession.isConfigured ? String(authSession.user?.uid || authSession.configuredUsername || "") : "";
            if (key === this.observedAccountKey) return;
            this.observedAccountKey = key;
            this.loadAll();
        });
        await this.loadAll();
    }

    bindEvents() {
        document.querySelector(".refresh-messages").addEventListener("click", () => this.loadAll());
        // Phones show one list at a time; wide screens show both columns and ignore the switch.
        const layout = document.querySelector(".messages-layout");
        document.querySelectorAll("[data-messages-tab]").forEach((tab) => tab.addEventListener("click", () => {
            layout.dataset.tab = tab.dataset.messagesTab;
            document.querySelectorAll("[data-messages-tab]").forEach((other) => other.setAttribute("aria-pressed", String(other === tab)));
            if (tab.dataset.messagesTab === "notifications") this.markClamped();
        }));
        this.moreButton.addEventListener("click", () => this.loadMoreTracking());
        this.notificationList.addEventListener("click", async (event) => {
            if (event.target.closest("a")) return;
            const item = event.target.closest(".notification-item");
            if (!item) return;
            if (item.classList.contains("is-clamped")) {
                const expanded = item.classList.toggle("is-expanded");
                item.setAttribute("aria-expanded", String(expanded));
                item.querySelector(".notification-more").textContent = expanded ? "收起" : "展开全文";
            }
            if (!item.classList.contains("unread") || !item.dataset.id || item.dataset.saving === "true") return;
            item.dataset.saving = "true";
            try {
                await jmApi.markNotification(item.dataset.id, true);
                item.classList.remove("unread");
                window.dispatchEvent(new CustomEvent("jm-notification-change"));
            } catch (error) {
                showToast(error.message || "消息状态更新失败", "warning");
            } finally {
                delete item.dataset.saving;
            }
        });
        this.notificationList.addEventListener("keydown", (event) => {
            if ((event.key === "Enter" || event.key === " ") && event.target.matches(".notification-item")) {
                event.preventDefault();
                event.target.click();
            }
        });
        document.addEventListener("click", (event) => {
            if (event.target.closest(".message-login")) openAccount();
        });
    }

    async loadAll() {
        const version = ++this.requestVersion;
        const refresh = document.querySelector(".refresh-messages");
        refresh.disabled = true;
        refresh.classList.add("is-spinning");
        this.moreButton.disabled = true;
        this.status.textContent = "读取中…";
        try {
            await authSession.loadLocalConfig();
            if (version !== this.requestVersion) return;
            if (!authSession.isConfigured) {
                this.renderConfigGate();
                return;
            }
            await jmApi.init();
            await authSession.loginFromLocalConfig();
            if (version !== this.requestVersion) return;
            const accountKey = String(authSession.user?.uid || authSession.configuredUsername || "");
            if (accountKey !== this.accountKey) {
                this.accountKey = accountKey;
                this.notificationList.replaceChildren();
                this.trackingList.replaceChildren();
                this.moreButton.hidden = true;
                this.resetTotals();
            }
            const results = await Promise.allSettled([
                this.loadNotifications(version), this.loadTracking(1, false, version),
            ]);
            if (version !== this.requestVersion) return;
            const failures = [];
            results.forEach((result, index) => {
                if (result.status !== "rejected") return;
                const label = index === 0 ? "通知" : "连载追踪";
                failures.push(`${label}：${result.reason?.message || "读取失败"}`);
                const container = index === 0 ? this.notificationList : this.trackingList;
                // Keep a previously loaded panel readable if only its refresh failed.
                if (!(index === 0 ? this.notificationsLoaded : this.trackingLoaded)) {
                    container.innerHTML = `<div class="message-empty"><p>${label}读取失败，点刷新重试</p></div>`;
                }
            });
            this.status.textContent = failures.length ? failures.join("；") : "已同步";
        } catch (error) {
            if (version !== this.requestVersion) return;
            this.status.textContent = error.message || "读取失败";
            this.renderError();
        } finally {
            if (version === this.requestVersion) {
                refresh.disabled = false;
                refresh.classList.remove("is-spinning");
                this.moreButton.disabled = false;
            }
        }
    }

    async loadMoreTracking() {
        const version = this.requestVersion;
        if (this.moreButton.disabled || document.querySelector(".refresh-messages").disabled) return;
        try {
            await this.loadTracking(this.trackingPage + 1, true, version);
        } catch (error) {
            if (version !== this.requestVersion) return;
            this.status.textContent = error.message || "追更加载失败";
            showToast(this.status.textContent, "warning");
        }
    }

    renderConfigGate() {
        const html = '<div class="message-empty"><p>登录后查看通知和追更</p><button class="btn btn-primary message-login" type="button">登录</button></div>';
        this.notificationList.innerHTML = html;
        this.trackingList.innerHTML = html;
        this.status.textContent = "未登录账号";
        this.moreButton.hidden = true;
        this.resetTotals();
    }

    renderError() {
        const html = '<div class="message-empty"><p>读取失败，检查账号或网络</p></div>';
        this.notificationList.innerHTML = html;
        this.trackingList.innerHTML = html;
        this.moreButton.hidden = true;
        this.resetTotals();
    }

    resetTotals() {
        this.notificationsLoaded = false;
        this.trackingLoaded = false;
        this.trackingPage = 1;
        this.trackingItems = [];
        this.trackingTotal = 0;
        document.querySelectorAll(".notification-total").forEach((el) => { el.textContent = "0"; });
        document.querySelectorAll(".tracking-total").forEach((el) => { el.textContent = "0"; });
    }

    async loadNotifications(version = this.requestVersion) {
        const raw = await jmApi.getNotifications();
        if (version !== this.requestVersion) return;
        this.notificationsLoaded = true;
        const list = Array.isArray(raw) ? raw : asList(raw?.list);
        document.querySelectorAll(".notification-total").forEach((el) => { el.textContent = String(Number(raw?.total) || list.length); });
        this.notificationList.innerHTML = list.length
            ? list.map((item) => this.notificationHtml(item)).join("")
            : '<div class="message-empty"><p>目前没有账号通知。</p></div>';
        this.markClamped();
    }

    /** Long notices fold to a few lines; only those that actually overflow get the expand affordance. */
    markClamped() {
        this.notificationList.querySelectorAll(".notification-item").forEach((item) => {
            const body = item.querySelector(".notification-copy p");
            if (!body.clientHeight || item.classList.contains("is-expanded")) return;
            const clamped = body.scrollHeight > body.clientHeight + 1;
            item.classList.toggle("is-clamped", clamped);
            if (clamped) item.setAttribute("aria-expanded", "false");
            else item.removeAttribute("aria-expanded");
        });
    }

    notificationHtml(item) {
        const unread = !isRead(item?.read);
        const content = this.notificationContent(item?.content);
        const isUpdateList = Array.isArray(item?.content) || /^\s*\[/.test(String(item?.content ?? ""));
        const title = item?.title || (isUpdateList ? "追更作品更新" : "账号通知");
        return `<article class="notification-item${unread ? " unread" : ""}" data-id="${escapeHtml(item?.id)}" role="button" tabindex="0"><i></i><span class="notification-copy"><span class="notification-head"><strong>${escapeHtml(title)}</strong><time>${escapeHtml(item?.date || item?.time || "")}</time></span><p>${content || "暂无详细内容"}</p><span class="notification-more" aria-hidden="true">展开全文</span></span></article>`;
    }

    notificationContent(value) {
        let parsed = value;
        if (typeof value === "string" && /^[\s]*[\[{]/.test(value)) {
            try { parsed = JSON.parse(value); } catch { parsed = value; }
        }
        if (Array.isArray(parsed)) {
            // Serial-update notices: one linked comic per line.
            return parsed.map((entry) => {
                if (!entry || typeof entry !== "object") return escapeHtml(plainText(entry));
                const id = entry.comicId || entry.aid || entry.album_id || entry.id;
                const label = entry.comicTitle || entry.name || entry.title || entry.content || `漫画 ${id || "更新"}`;
                const text = escapeHtml(plainText(label));
                return `<span class="notice-line">${id ? `<a href="./chapter.html?id=${encodeURIComponent(id)}">${text}</a>` : text}</span>`;
            }).filter(Boolean).join("");
        }
        if (parsed && typeof parsed === "object") return escapeHtml(plainText(parsed.content || parsed.name || parsed.title || JSON.stringify(parsed)));
        return escapeHtml(plainText(parsed));
    }

    async loadTracking(page, append, version = this.requestVersion) {
        if (this.trackingRequest?.version === version) return;
        const request = { version, page };
        this.trackingRequest = request;
        this.moreButton.disabled = true;
        try {
            const raw = await jmApi.getAlbumTrackingList(page);
            if (version !== this.requestVersion || this.trackingRequest !== request) return;
            this.trackingLoaded = true;
            const list = asList(raw?.item ?? raw?.list);
            this.trackingPage = page;
            this.trackingTotal = Math.max(Number(raw?.totalCnt ?? raw?.total) || 0, list.length);
            this.trackingItems = append ? [...this.trackingItems, ...list] : list;
            document.querySelectorAll(".tracking-total").forEach((el) => { el.textContent = String(this.trackingTotal); });
            this.trackingList.innerHTML = this.trackingItems.length
                ? this.trackingItems.map((item) => this.trackingHtml(item)).join("")
                : '<div class="message-empty"><p>还没有追踪连载。可在多章节漫画详情页开启追踪。</p></div>';
            this.trackingList.querySelectorAll("img[data-cover-fallback]").forEach((image) => {
                const fallbacks = image.dataset.coverFallback.split(" ");
                image.onerror = () => {
                    const next = fallbacks.shift();
                    if (next) image.src = next;
                    else image.onerror = null;
                };
            });
            this.moreButton.hidden = !list.length || this.trackingItems.length >= this.trackingTotal;
        } finally {
            if (this.trackingRequest === request) {
                this.trackingRequest = null;
                if (version === this.requestVersion) this.moreButton.disabled = false;
            }
        }
    }

    trackingHtml(item) {
        const timestamp = Number(item?.update_at ?? item?.updateAt);
        const updated = timestamp ? new Date(timestamp * 1000).toLocaleString("zh-CN") : "更新时间未知";
        const covers = jmApi.getCoverImageURLs(item?.id);
        return `<a class="tracking-item" href="./chapter.html?id=${encodeURIComponent(item?.id)}"><span class="tracking-cover"><img loading="lazy" src="${covers[0]}" data-cover-fallback="${covers.slice(1).join(" ")}" alt="" /></span><span class="tracking-copy"><strong>${escapeHtml(item?.name || `漫画 ${item?.id}`)}</strong><small>最近更新 · ${escapeHtml(updated)}</small></span></a>`;
    }
}

new MessagesPage().init().catch((error) => {
    const status = document.querySelector(".message-status");
    if (status) status.textContent = "消息页面加载失败";
    renderPageError(".notification-list", error, { title: "通知加载失败" });
    renderPageError(".tracking-list", error, { title: "连载追踪加载失败" });
});
