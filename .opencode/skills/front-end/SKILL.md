---
name: front-end
description: Build fast, premium login/signup/dashboard UI with inline CSS, system fonts and no external requests.
---

# Front-end skill (local project copy)

Applied to the clayd public pages.

## Rules
1. **Latency first**: inline critical CSS and tiny JS in each HTML file. No Google Fonts, no CDN scripts, no frameworks. Use `system-ui` font stack.
2. **Premium look**: dark navy background, aurora radial gradients, subtle grid overlay, glass cards (`backdrop-filter: blur`), 1px borders with low-contrast colors, soft shadows, generous spacing.
3. **Trust details**: clear focus rings, accessible contrast, labels, `autocomplete`, `aria-live` result areas, reduced-motion media query.
4. **Forms**: fetch JSON with short timeout, disable button while pending, show inline errors, show/copy generated API key in a read-only field, store it in `localStorage` only.
5. **Mobile**: single column under 640px, touch targets >= 44px, `viewport` meta.
6. **Navigation**: home → signup/login/download, no dead links. "Don't have an account? Create account" on login; "Already have an account? Sign in" on signup.
7. **Empty states**: no placeholder buttons that pretend to work; mark Windows beta as "Coming soon" when the binary is not ready.
