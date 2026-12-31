# Lancer scanner

A read-only OBD car scanner that runs in the browser. It shows live engine readings, records drives, maps fuel trim, compares drives and reads fault codes.

- iPhone: open the page in Bluefy, a browser with Web Bluetooth. Android: open it in Chrome.
- It needs a Bluetooth Low Energy ELM327 adapter, or tap "Try a pretend car".
- It never clears codes or writes to the car. Drives stay on the device.
- Plain files, no build step. When a file changes, raise the `scanner-1` name in `sw.js`.
