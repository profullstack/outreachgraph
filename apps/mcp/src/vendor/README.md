`auth-system-device.js` is based on the MIT-licensed RFC 8628 client from
profullstack/auth-system commit 3a2cf436c5cc0eda4d8a56bcfc27c1d78399a540
(PR #20). Copyright Profullstack.

Local changes support a durable checkpoint before displaying the code,
start-only and resume modes, a fixed deadline, and backoff for transient
poll failures. Preserve these behaviors when updating the upstream pin.
