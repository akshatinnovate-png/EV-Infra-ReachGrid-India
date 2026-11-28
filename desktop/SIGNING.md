# Code-signing the Windows installer

The build pipeline signs `ReachGrid-India-Setup.exe` automatically as soon as a certificate is configured. Without one
it builds an unsigned installer exactly as before (Windows then shows "Windows protected your PC" on first run).

## What to add

In the GitHub repository, open **Settings → Secrets and variables → Actions** and add:

| Secret | Value |
|---|---|
| `WIN_CSC_LINK` | the code-signing certificate (`.pfx` / `.p12`) as base64, or an `https://` link to it |
| `WIN_CSC_KEY_PASSWORD` | the certificate password |
| `WIN_PUBLISHER_NAME` | the certificate's subject common name (CN), exactly as issued |

To make the base64 value on Windows: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("cert.pfx")) | Set-Clipboard`.

The next push to `main` (or a manual run of the **Desktop app** workflow) then:

1. signs the installer and the app with that certificate (electron-builder, `CSC_LINK` / `CSC_KEY_PASSWORD`);
2. turns the updater's publisher check back on for that build (`rgSigned` in the packaged `package.json`), so signed
   versions only accept updates signed by the same publisher;
3. records the signature status (`Get-AuthenticodeSignature`) and says so in the release notes.

Existing unsigned installs (1.1.2 and earlier) still update to a signed version: their updater only checks the
SHA-512 integrity hash.

## Getting a certificate

Options to compare (check current eligibility and prices with the provider):

- **SignPath Foundation**: free code signing for open-source projects that meet its criteria; signing runs in
  SignPath's service rather than with a `.pfx` in this repository.
- **Certum Open Source Code Signing**: a low-cost certificate for open-source developers (individual identity).
- **An OV certificate** from a commercial CA (for a registered organisation): SmartScreen reputation builds up over
  the first downloads.
- **An EV certificate**: immediate SmartScreen reputation, but issued on a hardware token, so it needs a cloud HSM or
  a provider's signing service to work in CI.
- **Azure Trusted Signing** (Microsoft): a monthly-billed signing service; requires identity validation.

Only `.pfx`-based certificates work with the three secrets above as-is. SignPath and Azure Trusted Signing need their
own signing step in `.github/workflows/desktop.yml`.
