import WebKit

/// Separate browsing session. No access to the user's Safari or Chrome profile.
/// Site text never enters the planner. The page can only supply a target for
/// a label already present in the user's reviewed instructions.
@MainActor final class DoBrowser: NSObject, WKNavigationDelegate {
    let view: WKWebView
    let panel: BrowserWindow
    private var error: Error?
    private var page: URL?
    private var allowedHost: String?
    private var lastLoad: WKNavigation?

    let workspace: WorkspaceGate?

    init(workspace: WorkspaceGate? = nil, store: WKWebsiteDataStore? = nil) {
        self.workspace = workspace
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store ?? .nonPersistent()
        if workspace != nil { config.mediaTypesRequiringUserActionForPlayback = .all }
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        view = WKWebView(frame: .zero, configuration: config)
        panel = BrowserWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 590),
                         styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        super.init()
        panel.gate = workspace
        panel.isReleasedWhenClosed = false
        if let workspace {
            panel.contentView = WorkspaceContent(browser: view, gate: workspace)
        } else {
            panel.contentView = view
        }
        panel.center()
        view.navigationDelegate = self
    }

    // Apply the same policy to embedded documents. Third-party frames
    // deliberately stay unloaded, even when that disables an embedded widget.
    private func rejectNavigation(mainFrame: Bool) {
        if mainFrame { error = DoError("Blocked navigation outside the permitted website.") }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, action.targetFrame != nil,
              !action.shouldPerformDownload, permitsNavigation(url, host: allowedHost) else {
            rejectNavigation(mainFrame: action.targetFrame?.isMainFrame == true)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard let url = response.response.url, permitsNavigation(url, host: allowedHost) else {
            rejectNavigation(mainFrame: response.isForMainFrame)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError failure: Error) {
        if navigation === lastLoad, error == nil { error = failure }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError failure: Error) {
        if navigation === lastLoad, error == nil { error = failure }
    }

    func pageReference() throws -> String {
        try checkFocus()
        guard let page, view.url == page, !view.isLoading else { throw DoError("The page changed. Stopped.") }
        return String((view.title ?? "").prefix(250)) + "\n" + page.absoluteString
    }

    func checkFocus() throws {
        try Task.checkCancellation()
        if workspace != nil { return }
        guard panel.isKeyWindow, panel.isVisible, NSApp.isActive else { throw DoError("Browser focus changed. Stopped.") }
    }

    func visit(_ address: URL) async throws {
        try Task.checkCancellation()
        allowedHost = address.host
        error = nil
        page = nil
        panel.title = "Eavesy Do · " + (address.host ?? "")
        if workspace == nil {
            NSApp.activate(ignoringOtherApps: true)
            panel.makeKeyAndOrderFront(nil)
        }
        lastLoad = view.load(URLRequest(url: address))
        guard lastLoad != nil else { throw DoError("Couldn’t start navigation.") }
        try await settle()
        guard let loaded = view.url, permitsNavigation(loaded, host: allowedHost) else {
            throw DoError("The site redirected to another host. Check the page before continuing.")
        }
        // Retain the requested host across a redirect to www so that a
        // return to the original host remains within the approved scope.
        page = loaded
    }

    private func settle() async throws {
        for _ in 0..<150 {
            try await Task.sleep(for: .milliseconds(125))
            try checkFocus()
            if let error { throw error }
            if !view.isLoading, let current = view.url {
                panel.title = "Eavesy Do · " + (current.host ?? "")
                return
            }
        }
        view.stopLoading()
        throw DoError("The page took too long to load.")
    }

    // This script runs in a separate content world. Both phases resolve the
    // unique label again. Arguments are data, never interpolated JavaScript.
    static let targetScript = #"""
    if (location.href !== page) return 'Page changed. Stopped.';
    const clean = s => (s || '').trim().replace(/\s+/g,' ').toLowerCase();
    const query = fill ? 'input,textarea' : 'button,a[href],input[type=submit],input[type=button],[role=button]';
    const all = Array.from(document.querySelectorAll(query));
    if (all.length > 1500) return 'Too many controls on this page.';
    const matches = all.filter(e => {
        if (!e.getClientRects().length || e.matches(':disabled,[aria-disabled=true]') ||
            getComputedStyle(e).visibility !== 'visible') return false;
        const names = [e.getAttribute('aria-label'),e.title,e.placeholder,e.innerText,e.name,
            e.type === 'search' ? 'Search' : null,
            ...(Array.from(e.labels || []).map(l => l.innerText))];
        if (!fill && e.tagName === 'INPUT') names.push(e.value);
        return names.some(s => clean(s) === clean(label));
    });
    if (!matches.length) return 'No visible control with that label.';
    if (matches.length > 1 && (fill || !matches.every(a => a.tagName === 'A' &&
        !a.hasAttribute('download') && a.href && a.href === matches[0].href)))
        return 'More than one matching control.';
    const e = matches[0];
    if (revision) {
        const snapshot = globalThis.eavesyView;
        const original = snapshot?.elements[index];
        if (snapshot?.revision !== revision || !original || original[0] !== e ||
            original[1] !== e.href || original[2] !== e.type || original[3] !== e.outerHTML.slice(0,2048))
            return 'Shared control changed. Inspect the page again.';
    }
    if (fill) {
        if (!['search','text','textarea'].includes(e.type) || e.readOnly || e.value ||
            /password|passcode|pin\b|credit|card|payment|verification|one.time|secret|token|security.code|cvv|cc-|otp/i
            .test([label,e.name,e.id,e.autocomplete,e.placeholder,e.getAttribute('aria-label')].join(' ')))
            return 'Use an empty, non-sensitive text or search field.';
    }
    if (!commit) {
        e.scrollIntoView({block:'center',behavior:'instant'});
        globalThis.doTarget = e;
        globalThis.doSignature = [e.outerHTML.slice(0,2048),e.href,e.type].join('|');
        const r = e.getBoundingClientRect();
        return [r.x,r.y,r.width,r.height,e.tagName === 'A' && !e.hasAttribute('download') ? e.href : ''];
    }
    if (e !== globalThis.doTarget || [e.outerHTML.slice(0,2048),e.href,e.type].join('|') !== globalThis.doSignature)
        return 'The control changed. Stopped.';
    const r = e.getBoundingClientRect();
    if ([r.x,r.y,r.width,r.height].some((v,i) => Math.abs(v-rect[i]) > 1) ||
        !e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) return 'The target moved or is covered.';
    if (fill) {
        const signature = globalThis.doSignature;
        e.focus({preventScroll:true});
        if (document.activeElement !== e || e.value || location.href !== page ||
            [e.outerHTML.slice(0,2048),e.href,e.type].join('|') !== signature) return 'Field changed. Stopped.';
        e.value = value;
        e.dispatchEvent(new Event('input',{bubbles:true}));
        e.dispatchEvent(new Event('change',{bubbles:true}));
        if (e.value !== value) return 'Could not verify the typed text.';
    } else if (!link) { e.click(); }
    return true;
    """#

    func act(label: String, text: String?, runner: Controller, revision: String = "", index: Int = -1) async throws {
        try checkFocus()
        // Start a fresh observation for each action. If navigation is blocked
        // after dispatch, report that separately from the completed input.
        error = nil
        guard let page, page == view.url, !view.isLoading else { throw DoError("Page changed. Stopped.") }
        func evaluate(_ commit: Bool, _ rect: [Double], _ link: Bool) async throws -> Any? {
            let args: [String: Any] = [
                "revision": revision, "index": index, "label": label, "page": page.absoluteString, "fill": text != nil, "commit": commit,
                "rect": rect, "link": link, "value": commit ? (text ?? "") : ""
            ]
            let result: Any? = try await withCheckedThrowingContinuation { continuation in
                view.callAsyncJavaScript(Self.targetScript, arguments: args, in: nil, in: .defaultClient) { reply in
                    continuation.resume(with: reply)
                }
            }
            try Task.checkCancellation()
            if let failure = result as? String { throw DoError(failure) }
            return result
        }
        guard let info = try await evaluate(false, [], false) as? [Any], info.count == 5,
              let rect = Array(info.prefix(4)) as? [Double], let href = info[4] as? String else {
            throw DoError("Could not locate the web control.")
        }
        if workspace == nil {
            let box = CGRect(x: rect[0], y: view.isFlipped ? rect[1] : view.bounds.height - rect[1] - rect[3], width: rect[2], height: rect[3])
            let absolute = panel.convertToScreen(view.convert(box, to: nil))
            guard let primary = NSScreen.screens.first else { throw DoError("No display.") }
            try runner.highlight(CGRect(x: absolute.minX, y: primary.frame.maxY - absolute.maxY,
                                        width: absolute.width, height: absolute.height))
        }
        defer { runner.ring.orderOut(nil) }
        let link = href.isEmpty ? nil : try DoWorkflow.website(href)
        // Only ordinary same-host document links run automatically. Never
        // auto-activate arbitrary page script, submit buttons or downloads.
        let automatic = link.map { automaticLink(from: page, to: $0, label: label) } ?? false
        runner.title.stringValue = runner.stage + " · " + (page.host ?? "")
        if let link, link.host != page.host { runner.title.stringValue = "Open " + (link.host ?? "") }
        runner.detail.stringValue = text != nil ? "Type into " + label : label
        if let workspace {
            let action = text.map { "Enter “" + $0 + "” into " + label } ?? ("Click “" + label + "”")
            let destination = link.map { " → " + $0.absoluteString } ?? ""
            try await workspace.checkpoint(review: !revision.isEmpty && automatic ? nil : action + " on " + (page.host ?? "") + destination)
        } else if runner.agentProposed || (text == nil && !automatic) {
            try await runner.review { try self.checkFocus() }
        } else { try await Task.sleep(for: .milliseconds(650)) }
        try checkFocus()
        guard view.url == page, !view.isLoading, try await evaluate(true, rect, link != nil) as? Bool == true else {
            throw DoError("Website changed. Check the page.")
        }
        if let link {
            try await visit(link)
        } else {
            try await Task.sleep(for: .milliseconds(300))
            do { try await settle() }
            catch is CancellationError { throw CancellationError() }
            catch { throw DoError("Input dispatched. Check the page before repeating it. " + error.localizedDescription) }
            guard let current = view.url, permitsNavigation(current, host: allowedHost) else {
                throw DoError("Website changed. Check the new page.")
            }
            self.page = current
        }
        runner.report(text == nil ? "pressed" : "typed")
    }
}

func permitsNavigation(_ url: URL, host: String?) -> Bool {
    guard let host = host?.lowercased(), let target = url.host?.lowercased(), (try? DoWorkflow.website(url.absoluteString)) != nil else { return false }
    if target == host { return true }
    if host.hasPrefix("www.") { return target == String(host.dropFirst(4)) }
    return target == "www." + host
}

func automaticLink(from page: URL, to link: URL, label: String) -> Bool {
    guard link.scheme == "https", link.host == page.host, link.port == nil,
          link.user == nil, link.password == nil, link.query == nil, link.fragment == nil else { return false }
    let docs = ["documentation", "docs"]
    let name = label.lowercased()
    guard ["help", "about"].contains(name) || docs.contains(name) else { return false }
    let path = link.path.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    return path == name || (docs.contains(path) && docs.contains(name))
}
