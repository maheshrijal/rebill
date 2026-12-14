# Rebill

A free, open-source invoice generator that runs entirely in your browser. No server, no sign-up, no tracking — your data stays on your device.

🔗 **[rebill.mrjl.dev](https://rebill.mrjl.dev)**

## Features

- ✅ **100% Client-Side** — Works offline, no backend required
- ✅ **Auto-Save** — Drafts persist in localStorage
- ✅ **PDF Export** — High-quality PDF with multi-page support
- ✅ **JSON Import/Export** — Backup and restore invoice data
- ✅ **Responsive** — Works on desktop and mobile
- ✅ **Privacy-First** — No data leaves your browser
- ✅ **Agent-Ready** — WebMCP tools, a JavaScript API and prefill links for AI agents

## Quick Start

```bash
# Clone the repository
git clone https://github.com/maheshrijal/rebill.git
cd rebill

# Start dev server (requires Node.js)
make dev

# Or use Python
make serve
```

Open http://localhost:3000

## Usage

1. Fill in seller and customer details
2. Add line items
3. Click **Generate Bill** to preview
4. Click **Download PDF** to save

Your draft auto-saves as you type. Data persists in `localStorage`.

## For AI Agents

Agents can fill in, generate and download invoices without clicking through the form. Everything still runs in the browser, and there is no server API.

- **WebMCP tools**: in browsers that support [WebMCP](https://github.com/webmachinelearning/webmcp), the page registers `get_invoice`, `fill_invoice`, `generate_invoice` and `download_invoice_pdf`.
- **JavaScript API**: `window.rebill.generate(input)`, `getPdf()` (base64 PDF), `fill()`, `validate()` and more, for Playwright, Puppeteer and extensions.
- **Prefill links**: `https://rebill.mrjl.dev/#invoice=<URL-encoded JSON>` opens Rebill with the form filled in for the user to check and generate. The data stays in the URL fragment, which is never sent to the server. Links never generate an invoice or merge with the user's saved details.
- **The form**: every field has a label and a stable `id`/`name`, and errors are shown on the page instead of in `alert()` dialogs.

The input format is in [`schema/invoice-input.v1.json`](schema/invoice-input.v1.json), and [`llms.txt`](llms.txt) has full instructions with examples.

## Tech Stack

- HTML5, CSS3, Vanilla JavaScript
- jsPDF + html2canvas (PDF generation)
- No frameworks, no build step

## License

MIT
