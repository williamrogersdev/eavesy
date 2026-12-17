import SwiftUI
import WebKit

// A revision is single-use. Re-resolve the same element in the isolated
// content world both before review and at commit. Never accept JS or selectors.
struct AgentControl {
    let label: String
    let kind: String
    static func plain(_ text: String, limit: Int) -> Bool {
        !text.trimmingCharacters(in: .whitespaces).isEmpty && text.utf8.count <= limit &&
        !text.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) || $0.properties.isBidiControl }
    }
}

struct AgentPage {
    let revision: UUID
    let controls: [AgentControl]
    let excerpt: String

    func selection(_ request: BridgeRequest) throws -> AgentControl {
        guard revision == request.revision, let index = request.index, controls.indices.contains(index) else {
            throw DoError("Stale control. Read browser_status again. Never repeat an uncertain action.")
        }
        let target = controls[index]
        if target.kind == "fill" {
            guard let value = request.value, AgentControl.plain(value, limit: 500) else {
                throw DoError("Supply a short, non-sensitive single line.")
            }
        } else if request.value != nil { throw DoError("Only fill controls accept text.") }
        return target
    }

    var result: [String: Any] {
        ["revision": revision.uuidString, "excerpt": excerpt,
         "controls": controls.enumerated().map { ["index": $0.offset, "label": $0.element.label, "kind": $0.element.kind] as [String: Any] }]
    }

    static let script = #"""
    const controls = [], elements = [];
    const clean = x => (x || '').replace(/\s+/g,' ').trim();
    for (const e of Array.from(document.querySelectorAll('button,a[href],input,textarea,[role=button]')).slice(0,1500)) {
        if (!e.getClientRects().length || e.matches(':disabled,[aria-disabled=true],[download]') ||
            getComputedStyle(e).visibility !== 'visible') continue;
        const field = e.matches('input,textarea') && !['submit','button'].includes(e.type);
        if (field && (!['text','search','textarea'].includes(e.type) || e.value || e.readOnly)) continue;
        const label = [e.getAttribute('aria-label'),e.title,e.placeholder,field ? '' : e.innerText,
            e.labels?.[0]?.innerText,e.name,e.type === 'search' ? 'Search' : ''].map(clean).find(Boolean);
        if (!label || label.length > 100 || /[\u202a-\u202e\u2066-\u2069]/.test(label) ||
            /password|passcode|pin\b|credit|card|payment|verification|one.time|secret|token|security.code|cvv|cc-|otp/i
             .test([label,e.name,e.id,e.autocomplete,e.placeholder].join(' '))) continue;
        controls.push({label,kind:field?'fill':'click'});
        elements.push([e,e.href,e.type,e.outerHTML.slice(0,2048)]);
        if (controls.length === 40) break;
    }
    globalThis.eavesyView = {revision,elements};
    return {controls,excerpt:document.body.innerText.slice(0,3000)};
    """#
}

extension BrowserJob {
    func snapshot() async {
        guard sharing, proposal?.assistant == false, !runner.cancelled,
              let url = browser.view.url, permitsNavigation(url, host: sharedHost), !browser.view.isLoading else { return }
        let revision = UUID()
        do {
            let raw: Any? = try await withCheckedThrowingContinuation { continuation in
                browser.view.callAsyncJavaScript(AgentPage.script, arguments: ["revision": revision.uuidString],
                    in: nil, in: .defaultClient) { continuation.resume(with: $0) }
            }
            guard sharing, !runner.cancelled, browser.view.url == url,
                  let data = raw as? [String: Any], let rows = data["controls"] as? [[String: String]],
                  let text = data["excerpt"] as? String else { return }
            let controls = rows.compactMap { row -> AgentControl? in
                guard let name = row["label"], let kind = row["kind"], AgentControl.plain(name, limit: 400) else { return nil }
                return AgentControl(label: name, kind: kind)
            }
            guard controls.count == rows.count else { return }
            observation = AgentPage(revision: revision, controls: controls, excerpt: text)
        } catch { observation = nil }
    }

    func continueJob(_ request: BridgeRequest) throws {
        guard gate.completed, runner.job == nil, !runner.cancelled, sharing,
              let page = observation, let index = request.index, total < 48 else { throw DoError("No active shared view. Check Do.") }
        let control = try page.selection(request)
        observation = nil
        shared = nil
        succeeded = false
        total += 1
        step = total
        summary = "Checking shared control"
        browser.panel.orderOut(nil)
        gate.restart()
        runner.job = Task { [weak self] in
            guard let self else { return }
            defer { runner.job = nil }
            do {
                try await browser.act(label: control.label, text: request.value, runner: runner,
                                      revision: page.revision.uuidString, index: index)
                succeeded = true
                await snapshot()
                summary = "Action sent"
                gate.finish("Input dispatched. Check the result before continuing.")
            } catch {
                // A new observation permits replanning, never automatic replay.
                await snapshot()
                summary = runner.cancelled ? "Stopped" : "Check the page"
                gate.finish(runner.cancelled ? "Stopped" : error.localizedDescription)
            }
        }
    }
}
