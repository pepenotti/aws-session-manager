# AWS Session Manager

A Chrome extension (Manifest V3) for managing multiple AWS IAM console sessions simultaneously, with AES-256-GCM encrypted credential storage and automatic form fill.

## Features

- **Multi-account sessions** — Log in to multiple AWS accounts in parallel using the AWS OAuth multi-session endpoint (no existing sessions are displaced)
- **Encrypted credential storage** — IAM usernames and passwords are encrypted with AES-256-GCM; the master passphrase is never stored on disk
- **PBKDF2 key derivation** — 310,000 iterations, SHA-256, random salt per installation
- **Auto-fill** — Automatically fills the AWS IAM sign-in form (account ID, username, password) and submits
- **Session tracking** — Tracks active sessions by reading `aws-userInfo` cookies; detects multi-session console URLs
- **Session expiry polling** — Background alarm checks for expired sessions and updates the popup badge
- **Survey modal dismissal** — Automatically closes the AWS post-login survey modal

## Installation

> The extension is not published to the Chrome Web Store. Load it as an unpacked extension.

1. Clone or download this repository.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the root folder of this repository.
5. The extension icon will appear in the toolbar.

### Generating icons (optional)

PNG icons are not included in the repository. Regenerate them with:

```bash
brew install librsvg   # if not already installed
./icons/generate.sh
```

This produces `icon16.png`, `icon32.png`, `icon48.png`, and `icon128.png` from `icons/icon.svg`.

## Usage

1. Click the extension icon to open the popup.
2. On first run, set a **master passphrase** in the Options page — this passphrase encrypts all stored credentials and is required every time Chrome starts.
3. Add AWS accounts via the Options page: enter an account ID, IAM username, and IAM password. Credentials are stored encrypted in `chrome.storage.local`.
4. Click **Login** next to any account in the popup. The extension:
   - Opens the AWS sign-in page (or the OAuth multi-session endpoint if other sessions are already active)
   - Auto-fills and submits the form
   - Tracks the new session

## Security notes

- The master passphrase is held only in the service worker's memory and is cleared when the browser shuts down.
- Credentials are encrypted before being written to `chrome.storage.local`; the raw passphrase and plaintext passwords are never persisted.
- `chrome.storage.session` is used only for transient state (`pendingAutofill`, `activeSessions`) and is cleared when the browser session ends.
- All production logs are limited to generic failure messages — no credentials, account IDs, or usernames are ever logged.

## License

This project is released into the public domain under the [Unlicense](LICENSE). Do whatever you want with it.
