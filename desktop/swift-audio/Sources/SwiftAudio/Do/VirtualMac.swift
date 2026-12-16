import AppKit
import Foundation

/// Run only a dedicated, user-provisioned guest. No mounted directories,
/// clipboard, audio forwarding, shell interpolation or host app fallback.
@MainActor final class VirtualMac: ObservableObject {
    static let name = "eavesy-workspace"
    static let guestHelper = "/Applications/Eavesy.app/Contents/MacOS/SwiftAudio"
    static let boot = ["run", name, "--no-graphics", "--no-clipboard", "--no-audio"]
    static let launch = ["exec", "-i", name, guestHelper, "--do-draft"]
    @Published private(set) var status = ""
    @Published private(set) var running = false
    @Published private(set) var ready = false
    private var machine: Process?
    private var channel: Process?
    private var bootTask: Task<Void, Never>?
    private var pipe: Pipe?
    private var output: Pipe?
    private var shuttingDown = false

    private var phaseChanged: ((GuestPhase) -> Void)?
    private var cancelRequested = false
    private var events = GuestEvents()

    private func notify(_ phase: GuestPhase) {
        guard let callback = phaseChanged else { return }
        if phase.terminal { phaseChanged = nil }
        switch phase {
        case .running: if !cancelRequested { status = "Running inside the virtual Mac." }
        case .finished: status = "Draft finished in the virtual Mac."
        case .failed: status = "Draft failed. Check the virtual Mac."
        case .stopped: status = "Draft stopped. The virtual Mac is still running."
        case .disconnected: status = "Lost contact. Check the guest before retrying."
        default: break
        }
        callback(phase)
    }

    func cancelDraft() {
        guard phaseChanged != nil, !cancelRequested else { return }
        cancelRequested = true
        if channel == nil {
            bootTask?.cancel()
            notify(.stopped)
        } else {
            status = "Waiting for cancellation. If the guest stalls, open its desktop, save work and stop the virtual Mac."
            if ready { sendCancellation() }
        }
    }

    private func sendCancellation() {
        guard let pipe, channel != nil else { notify(.disconnected); return }
        // A live guest can take time to stop. Only its reply or a transport
        // failure can resolve the request, even after the user closes Watch.
        do { try pipe.fileHandleForWriting.write(contentsOf: Data("cancel-draft\n".utf8)) }
        catch { notify(.disconnected) }
    }

    static var executable: URL? {
        ["/opt/homebrew/bin/tart", "/usr/local/bin/tart", FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/tart").path]
            .first(where: FileManager.default.isExecutableFile(atPath:))
            .map { URL(fileURLWithPath: $0) }
    }

    private func process(_ args: [String]) throws -> Process {
        guard let binary = Self.executable else { throw DoError("Install Tart and prepare a Mac named eavesy-workspace.") }
        let child = Process()
        child.executableURL = binary
        child.arguments = args
        child.standardInput = FileHandle.nullDevice
        child.standardOutput = FileHandle.nullDevice
        child.standardError = FileHandle.nullDevice
        return child
    }

    func start(_ command: String, proposal: GuestProposal? = nil, onPhase: ((GuestPhase) -> Void)? = nil) {
        guard !running, !shuttingDown else { onPhase?(.failed); return }
        guard command.utf8.count <= 12000 else { status = "Shorten the draft."; onPhase?(.failed); return }
        phaseChanged = onPhase
        cancelRequested = false
        events = GuestEvents()
        do {
            let vm = try process(Self.boot)
            vm.terminationHandler = { [weak self] child in
                Task { @MainActor in
                    guard let self, self.machine === child else { return }
                    self.cleanup()
                    self.status = child.terminationStatus == 0 ? "Virtual Mac stopped." :
                        "Couldn’t run eavesy-workspace. Check that the Tart guest exists and is stopped."
                }
            }
            try vm.run()
            machine = vm
            running = true
            status = "Starting the virtual Mac…"
            bootTask = Task { [weak self] in
                guard let self else { return }
                do {
                    for _ in 0..<60 {
                        try await Task.sleep(for: .seconds(2))
                        guard machine === vm, vm.isRunning else { return }
                        if try await probe() {
                            try Task.checkCancellation()
                            guard machine === vm, vm.isRunning else { return }
                            try present(command, proposal: proposal)
                            return
                        }
                    }
                    throw DoError("Guest unavailable. Check Tart Guest Agent and the Eavesy installation inside the VM.")
                } catch is CancellationError {
                } catch {
                    guard machine === vm else { return }
                    notify(.failed)
                    status = error.localizedDescription
                }
            }
        } catch { notify(.failed); status = error.localizedDescription }
    }

    private func probe() async throws -> Bool {
        let child = try process(["exec", Self.name, "/bin/test", "-x", Self.guestHelper])
        return try await withCheckedThrowingContinuation { continuation in
            child.terminationHandler = { p in continuation.resume(returning: p.terminationStatus == 0) }
            do {
                try child.run()
                DispatchQueue.global().asyncAfter(deadline: .now() + 4) {
                    if child.isRunning { child.terminate() }
                }
            } catch { continuation.resume(throwing: error) }
        }
    }

    private func present(_ command: String, proposal: GuestProposal?) throws {
        let encoder = JSONEncoder()
        let payload = try (proposal.map { try encoder.encode($0) } ?? encoder.encode(command)) + Data([10])
        let child = try process(Self.launch)
        let input = Pipe()
        child.standardInput = input
        let response = Pipe()
        child.standardOutput = response
        child.terminationHandler = { [weak self] p in
            Task { @MainActor in
                guard let self, self.channel === p else { return }
                self.ready = false
                self.channel = nil
                self.pipe = nil
                self.closeOutput()
                self.status = "Guest Do closed. Open the desktop to inspect the result."
                self.notify(.disconnected)
            }
        }
        try child.run()
        channel = child
        pipe = input
        output = response
        status = "Waiting for Eavesy inside the guest…"
        DispatchQueue.global().async { [weak self] in
            do { try input.fileHandleForWriting.write(contentsOf: payload) }
            catch {
                Task { @MainActor [weak self] in
                    guard let self, self.channel === child else { return }
                    self.notify(.disconnected)
                    self.status = "Guest input closed. Check the virtual Mac before retrying."
                }
                return
            }
            let confirmed = Self.confirmed(response.fileHandleForReading)
            Task { @MainActor [weak self] in
                guard let self, self.channel === child, child.isRunning else { return }
                response.fileHandleForReading.readabilityHandler = { [weak self] handle in
                    let data = handle.availableData
                    if data.isEmpty { handle.readabilityHandler = nil }
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.channel === child, self.phaseChanged != nil else { return }
                        if data.isEmpty { self.notify(.disconnected); return }
                        for event in self.events.consume(data) { self.notify(event) }
                    }
                }
                if confirmed {
                    self.ready = true
                    if self.cancelRequested { self.sendCancellation() }
                    else {
                        self.status = "Open the guest desktop to review and run the draft."
                        self.notify(.awaitingGuest)
                    }
                } else {
                    self.notify(.disconnected)
                    self.status = "No guest acknowledgement. Check Eavesy inside the VM."
                }
            }
        }
    }

    nonisolated static func confirmed(_ handle: FileHandle, timeout: TimeInterval = 20) -> Bool {
        let expected = Data("draft-ready\n".utf8)
        var data = Data()
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        var fd = pollfd(fd: handle.fileDescriptor, events: Int16(POLLIN), revents: 0)
        while data.count < expected.count {
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            guard remaining > 0, poll(&fd, 1, Int32(remaining * 1000)) > 0 else { return false }
            // Foundation can wait to fill the requested count on pipes. A
            // single POSIX read consumes just the bytes ready after poll.
            var byte: UInt8 = 0
            guard Darwin.read(fd.fd, &byte, 1) == 1 else { return false }
            data.append(byte)
        }
        return data == expected
    }

    nonisolated static func desktopURL(_ address: String) -> URL? {
        let parts = address.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4, parts.allSatisfy({ UInt8($0).map(String.init) == String($0) }),
              parts[0] == "10" || (parts[0] == "192" && parts[1] == "168") ||
              (parts[0] == "172" && (16...31).contains(Int(parts[1]) ?? 0)) else { return nil }
        return URL(string: "vnc://" + address)
    }

    func watch() {
        guard let vm = machine, vm.isRunning else { return }
        do {
            let child = try process(["ip", Self.name, "--resolver", "agent"])
            let output = Pipe()
            child.standardOutput = output
            child.terminationHandler = { [weak self] p in
                let data = output.fileHandleForReading.readDataToEndOfFile()
                let address = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                Task { @MainActor in
                    guard let self, self.machine === vm, vm.isRunning else { return }
                    guard p.terminationStatus == 0, let url = Self.desktopURL(address), NSWorkspace.shared.open(url) else {
                        self.status = "Guest desktop unavailable. Check Screen Sharing in the virtual Mac."
                        return
                    }
                }
            }
            try child.run()
        } catch { status = error.localizedDescription }
    }

    func shutdown() async {
        shuttingDown = true
        guard let vm = machine else { return }
        stop()
        for tick in 0..<300 {
            guard machine === vm, vm.isRunning else { return }
            if tick == 100 { vm.interrupt() }
            do { try await Task.sleep(for: .milliseconds(100)) }
            catch { break }
        }
        if machine === vm, vm.isRunning {
            // Do not hard-kill a guest with unsaved work. The signal was sent
            // only to our child. Surface a failure if Tart did not honor it.
            status = "The virtual Mac may still be running. Check Tart."
            NSLog("Eavesy could not confirm virtual Mac shutdown. Check Tart.")
        }
    }

    func stop() {
        guard let vm = machine, vm.isRunning else { return }
        status = "Stopping virtual Mac…"
        ready = false
        bootTask?.cancel()
        vm.terminate()
    }

    private func closeOutput() {
        output?.fileHandleForReading.readabilityHandler = nil
        output = nil
    }

    private func cleanup() {
        notify(.disconnected)
        bootTask?.cancel()
        bootTask = nil
        pipe = nil
        closeOutput()
        if let channel, channel.isRunning { channel.terminate() }
        channel = nil
        machine = nil
        running = false
        ready = false
    }
}
