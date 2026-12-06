/**
 * The 404 page's model (P3-2).
 *
 * 职责: 说出**哪个地址**没有页面，并列出**确实存在**的页面。
 * 禁止: 在这里判断路由（那是服务端的规则）。
 *
 * 为什么页面列表来自服务端（`GET /api/pages`）：路由表是**进程内存里的**
 * 事实 —— 磁盘上的文件可以更新，但跑着的进程还没认到 ⇒ 页面必须列出
 * **这个进程能服务的**地址，而不是磁盘上有的文件（那会把读者带到一个
 * 同样 404 的地址）。
 */
(function () {
	"use strict";

	/**
 * The pages this process serves (server's truth).
 *
 * Why the **server**: the route table lives in the running process, so a
 * dashboard that is older than the files on disk serves fewer pages than the
 * disk has. Listing the disk's files would send the reader to an address
 * that 404s again.
 */
async function loadPages() {
	try {
		const res = await fetch("/api/pages", { headers: { accept: "application/json" } });
		if (!res.ok) return [];
		const body = await res.json();
		return body && Array.isArray(body.pages) ? body.pages : [];
	} catch {
		// The dashboard's own API is unreachable: the page still says which
		// address was asked for, which is the important half.
		return [];
	}
}

/**
 * Draw the page: the requested address, the pages that exist, and the chrome.
 *
 * The chrome (title + navigation + language switch) has exactly one source:
 * common.js's `renderChrome()`.
 */
async function render() {
	const wanted = document.getElementById("nf-requested");
	if (wanted) wanted.textContent = location.pathname;
	const list = document.getElementById("nf-pages");
	const pages = await loadPages();
	if (list) {
		list.textContent = "";
		for (const href of pages) {
			const li = document.createElement("li");
			const a = document.createElement("a");
			a.href = href;
			a.textContent = href;
			// A path is an identifier, not prose: it must not be translated.
			a.setAttribute("data-i18n-keep", "");
			li.appendChild(a);
			list.appendChild(li);
		}
	}
	if (window.UI && typeof window.UI.renderChrome === "function") window.UI.renderChrome();
}

if (document.readyState === "loading") {
	document.addEventListener("DOMContentLoaded", () => {
		render();
	});
} else {
	render();
}

window.NotFound = { loadPages };
})();
