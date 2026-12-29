# label-printer

A web app that prints PDFs and photos from an iPhone to a VRETTI 420B label printer over Bluetooth.

Open https://edwardpage3054.github.io/label-printer/ in the **Bluefy** browser (Safari has no Web Bluetooth).
Files stay on the phone and are sent only to the printer.

- `index.html`, `style.css`, `app.js`: the app. No build step.
- `test.html`: prints a small test label.
- `vendor/pdfjs`: pdf.js 4.10.38 (Apache 2.0).

The printer takes TSPL commands at 203 dpi.
