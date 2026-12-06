import EavesyKit
import SwiftUI

/// What a conversation with Eavesy is about.
enum AskScope: Identifiable, Hashable {
    /// Everything in the account. `start` is a question to send at once.
    case everything(start: String? = nil)
    /// One recording: answered from its transcript and summary.
    case recording(id: String, title: String)

    var id: String {
        switch self {
        case .everything: "everything"
        case .recording(let id, _): id
        }
    }
}

/// Ask Eavesy: a question, and an answer read from what the user has kept.
/// The conversation lasts as long as the sheet is open.
struct AskView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let scope: AskScope
    @State private var thread: [AskMessage] = []
    @State private var draft = ""
    @State private var waiting = false
    @State private var failure: String?
    @FocusState private var typing: Bool

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollViewReader { page in
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        if thread.isEmpty { opening }
                        ForEach(thread) { message in
                            Bubble(message: message).id(message.id)
                        }
                        if waiting { Thinking(scope: scope).id("waiting") }
                        if let failure { failed(failure).id("failure") }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Ev.gutter)
                    .padding(.vertical, 16)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: thread.count) { scroll(page) }
                .onChange(of: waiting) { scroll(page) }
            }
            if model.signedIn { composer } else { signedOut }
        }
        .background(Ev.paper)
        .onAppear {
            if case .everything(let start?) = scope, thread.isEmpty { send(start) } else { typing = true }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Mascot(pose: waiting ? .thinking : .idle, size: 26)
            VStack(alignment: .leading, spacing: 0) {
                Text("Ask Eavesy").font(Ev.head).foregroundStyle(Ev.ink)
                if case .recording(_, let title) = scope {
                    Text(title).font(Ev.small).foregroundStyle(Ev.ink3).lineLimit(1)
                }
            }
            Spacer()
            Button("Done") { dismiss() }
                .font(Ev.ui)
                .foregroundStyle(Ev.ink2)
                .frame(height: 44)
        }
        .padding(.horizontal, Ev.gutter)
        .padding(.top, 10)
        .padding(.bottom, 6)
    }

    /// Before the first question: what this is for, and a few to start from.
    private var opening: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(intro)
                .font(Ev.reading)
                .foregroundStyle(Ev.ink2)
                .fixedSize(horizontal: false, vertical: true)
            if model.signedIn {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(starters, id: \.self) { question in
                        Button { send(question) } label: {
                            Text(question)
                                .font(Ev.ui)
                                .foregroundStyle(Ev.ink)
                                .multilineTextAlignment(.leading)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                                .background(Ev.well, in: RoundedRectangle(cornerRadius: Ev.rPanel, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(.top, 8)
    }

    private var intro: String {
        switch scope {
        case .everything: "Ask about anything you've recorded or saved: meetings, voice notes, notes and pictures, from this iPhone and your other devices."
        case .recording: "Ask about this recording. The answer comes from what was said in it."
        }
    }

    private var starters: [String] {
        switch scope {
        case .everything: ["What did I agree to do this week?", "Sum up my last meeting", "What's still undecided?"]
        case .recording: ["What was decided?", "What do I need to do next?", "Write a short follow-up message"]
        }
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField("Ask a question", text: $draft, axis: .vertical)
                .font(Ev.reading)
                .foregroundStyle(Ev.ink)
                .lineLimit(1...5)
                .focused($typing)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Ev.well, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            Button {
                send(draft)
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 17, weight: .bold))
                    .foregroundStyle(Ev.onCoat)
                    .frame(width: 42, height: 42)
                    .background(Ev.coat.opacity(canSend ? 1 : 0.35), in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel("Send")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    private var signedOut: some View {
        HStack(spacing: 12) {
            Text("Sign in to ask about what you've kept.")
                .font(.footnote)
                .foregroundStyle(Ev.ink2)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Sign in") {
                dismiss()
                model.beginSignIn()
            }
            .buttonStyle(WellButtonStyle())
        }
        .padding(.horizontal, Ev.gutter)
        .padding(.vertical, 10)
    }

    private func failed(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(message).font(.subheadline).foregroundStyle(Ev.warnInk).fixedSize(horizontal: false, vertical: true)
            Button("Try again") { answer() }.buttonStyle(WellButtonStyle())
        }
    }

    private var canSend: Bool {
        !waiting && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func send(_ question: String) {
        let asked = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !asked.isEmpty, !waiting else { return }
        draft = ""
        thread.append(AskMessage(role: .user, text: asked))
        answer()
    }

    /// Answers the last question in the thread. Also the retry: a failed
    /// question is still the thread's last line.
    private func answer() {
        guard !waiting, thread.last?.role == .user else { return }
        waiting = true
        failure = nil
        let asked = thread
        Task {
            do {
                let reply: String = switch scope {
                case .everything: try await model.api.ask(asked)
                case .recording(let id, _): try await model.api.ask(aboutRecording: id, asked)
                }
                thread.append(AskMessage(role: .assistant, text: reply))
            } catch {
                model.loadFailed(error)
                failure = Self.explain(error)
            }
            waiting = false
        }
    }

    private static func explain(_ error: Error) -> String {
        switch error {
        case APIError.unauthorized: "Sign in again to ask Eavesy."
        case APIError.http(status: 429, _): "That's the limit for now. Try again in a little while."
        case APIError.http(status: 409, _): "This recording is still being written down. Try again in a minute."
        case APIError.network: "Couldn't reach Eavesy. Check your connection."
        default: "Couldn't get an answer just now."
        }
    }

    private func scroll(_ page: ScrollViewProxy) {
        withAnimation(.easeOut(duration: 0.2)) {
            if waiting { page.scrollTo("waiting", anchor: .bottom) } else if let last = thread.last { page.scrollTo(last.id, anchor: .top) }
        }
    }
}

/// The user's question sits to the right in a well; Eavesy's answer is set on
/// the page like the rest of what the app shows.
private struct Bubble: View {
    let message: AskMessage

    var body: some View {
        switch message.role {
        case .user:
            Text(message.text)
                .font(Ev.reading)
                .foregroundStyle(Ev.ink)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Ev.coatSoft, in: RoundedRectangle(cornerRadius: Ev.rPanel, style: .continuous))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, 44)
        case .assistant:
            Text(Self.styled(message.text))
                .font(Ev.reading)
                .lineSpacing(5)
                .foregroundStyle(Ev.ink)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// Bold and italics as written; lines and lists stay as the answer has them.
    private static func styled(_ text: String) -> AttributedString {
        let dotted = text.replacingOccurrences(of: "(?m)^- ", with: "•  ", options: .regularExpression)
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: dotted, options: options)) ?? AttributedString(dotted)
    }
}

private struct Thinking: View {
    let scope: AskScope

    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(label).font(.subheadline).foregroundStyle(Ev.ink2)
        }
        .accessibilityElement(children: .combine)
    }

    private var label: String {
        switch scope {
        case .everything: "Looking through what you've kept…"
        case .recording: "Reading the transcript…"
        }
    }
}
