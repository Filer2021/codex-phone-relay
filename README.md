# Codex Phone Relay

Leave VS Code and Codex running on your Linux PC and pick up the conversation from your phone. Codex Phone Relay is a community-built extension for people who keep a workstation or home PC on around the clock. Walk away from the desk, check what Codex is doing, answer a question, send a photo, or steer the same chat through a phone browser.

The phone connects directly to your PC. Use your home Wi-Fi nearby, or connect to a VPN that can reach your home network when you are away. The relay is self-hosted and uses your existing Codex sign-in.

Codex Phone Relay is designed for people who primarily use the **Codex extension in Visual Studio Code**, especially on Linux. OpenAI's built-in mobile Remote setup starts in the **ChatGPT desktop app** on Windows or macOS. [OpenAI's Remote setup guide](https://learn.chatgpt.com/docs/remote-connections#before-you-set-up-mobile-access)

## What you can do

- Follow existing chats and see when Codex is working, waiting for an answer, or waiting for approval.
- Start a chat, send a follow-up, or steer an active turn.
- Pick a model, reasoning effort, and access mode from those Codex offers.
- Answer questions, respond to supported approvals, attach files or photos, and download files shared in replies.

## Set up

**Host requirements** are a Linux x64 PC, desktop VS Code, Node.js on the desktop session's PATH, and the official Codex extension signed in to your account. The phone only needs a browser. Keep the PC awake and the VS Code window open.

1. Install the official Codex extension, `openai.chatgpt`, and install the Linux x64 VSIX from [GitHub Releases](https://github.com/Filer2021/codex-phone-relay/releases/latest). In VS Code, open the Extensions menu and choose **Install from VSIX**, or run `code --install-extension <path-to-vsix>`. The Codex dependency is available in the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt) and [Open VSX](https://open-vsx.org/extension/openai/chatgpt/).
2. Run **Codex Phone Relay: Set Up** from the command palette and select the PC address your phone can reach. Choose the PC's Ethernet or Wi-Fi address for LAN access.
3. After current Codex work finishes, run **Developer: Reload Window** once. Reopen the existing Codex chat as needed.
4. Run **Codex Phone Relay: Pair Phone**. Open the displayed address on your phone and enter the pairing code. You can also copy the pairing link from the same menu. Keep the VS Code window open while you use the phone.

For example, the phone page might be `http://192.168.1.50:43821`. Use the address shown by **Pair Phone** for your PC. Away from home, connect your VPN and open the same address. WireGuard and other VPNs work when they route the phone to the PC's private IPv4 address and your firewall allows the connection. The relay binds to the selected address. Keep its port off the public internet.

## Port to another system

The ready-to-install release targets **Linux x64**. The source is open under the MIT license, so if you use Codex in VS Code on Windows, macOS, or another Linux architecture, you can ask Codex on that computer to adapt the relay to your setup.

Copy this prompt and give it to Codex in VS Code on the computer you want to use as the host. [Open the prompt with GitHub's copy button](https://github.com/Filer2021/codex-phone-relay#port-to-another-system).

```text
Port Codex Phone Relay to this computer, then build and install a local
VSIX for my desktop VS Code.

Source: https://github.com/Filer2021/codex-phone-relay

Detect my host OS and CPU architecture, and check where my installed
Codex extension runs its app server. Work in a separate clone or branch.
Adapt the launcher, local interprocess connection, and file permissions
for this host. Keep browser pairing, the loopback default, and Codex's
normal approval rules. Publish only if I explicitly ask for it.

Build and install the matching VSIX locally. Verify browser pairing and
a message in a test chat. Tell me what worked, what needs manual testing,
and how to connect my phone over my private Wi-Fi or VPN.
```

A local port depends on how the Codex extension runs on your host. Ask Codex to verify compatibility before relying on the port away from home.

## Chat behavior

The selected VS Code window runs the official Codex app-server. The relay uses that process's connection and your existing Codex account. It sends its own protocol requests over the same connection using the official extension's `chatgpt.cliExecutable` setting. A saved chat can be reopened on either screen. One window hosts the configured address and port at a time. The phone shows that window's name. Its live activity, approvals, and questions come from the Codex process in that window. To switch, run **Codex Phone Relay: Stop Hosting Here** in the host window, then **Pair Phone** in the window you want to use. The same address and browser pairing carry over when both windows use the same VS Code profile.

The browser lists existing local chats from the current account. **New chat** opens a draft in a folder from the connected VS Code window. Sending the first message creates the chat. The model and reasoning effort controls use the options returned by Codex for that chat or folder, and apply the selection when you send. A running turn can be steered with its current settings. The chat list distinguishes working, waiting for approval, and waiting for a reply.

Use **Access** to select a permission mode allowed by Codex for the folder or chat. Changes to an existing chat apply to subsequent turns. **Full access** uses the same native permission preset as VS Code. Set **Codex Phone Relay › Default Access** in VS Code if you want a specific initial access mode for every new phone chat. Some requests, such as connector actions, have their own approval flow.

If Codex offers **Approve similar commands**, the phone shows the matching command prefix and returns the approval choice that Codex supplied. **Approve for this session** appears when offered. The relay also supports ordinary Codex questions and one-time command or file approvals. Codex requests that need desktop verification, permission changes, or a private answer over HTTP stay on the desktop. Codex keeps its own approval, sandbox, and workspace rules.

## Files and pictures

Tap **Attach** next to the message box to pick files or photos from your phone. Send up to four files per message, with a limit of 20 MB per file. You can send attachments on their own or with a message, including in a new chat. The relay passes PNG, JPEG, GIF, and WebP images to Codex as image inputs. Other files are copied to the PC and referenced by their local path for Codex to read.

The chat previews shared images and offers downloads for local file links in Codex replies. The relay serves files linked from the chat's working folder, the Codex image export folder, or `/mnt/data`, plus uploads already in that chat. Downloads use the same browser pairing. Browse away from a chat and reopen it to refresh its download links after a relay restart.

## Connection settings

The pairing code survives VS Code restarts and stays the same until you choose **Rotate Pairing Code** in VS Code or select it from **Pair Phone**. Rotation signs out every paired browser. A browser that keeps its cookie stays paired across restarts. Use the same code if its cookie is cleared or expires.

**Codex Phone Relay: Stop and Sign Out Phones** closes the page and removes access for paired browsers. The pairing code stays valid. Use **Pair Phone** to start the listener again, or enable `codexPhone.autoStart` in VS Code Settings for future windows.

LAN mode uses HTTP. Use it on a trusted network. For HTTPS, set `codexPhone.tlsCertificate` and `codexPhone.tlsKey` to PEM files, using a certificate that covers the chosen IP address and is trusted by your phone. Stop and start the relay after changing its network settings.

To uninstall, run **Codex Phone Relay: Restore Original Codex Launcher**, reload after active work completes, then uninstall the relay. Codex uses its normal bundled executable after the reload.

## Development

```sh
npm ci
npm test
npm run package
```

The integration test runs the launcher and HTTP server against a scripted Codex protocol fixture. The relay has no runtime npm dependencies. The released build targets Linux x64. Tested there with the official Codex VS Code extension 26.1201.41126 and bundled Codex CLI 0.174.0-alpha.17.

The source is available under the [MIT License](LICENSE).
