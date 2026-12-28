# web-src

`trading.js` is the source of `web/vendor/trading.js`. Rebuild it with:

```bash
npm install @nktkas/hyperliquid@0.33.3 viem esbuild
npx esbuild web-src/trading.js --bundle --format=iife --minify --target=es2020 --outfile=web/vendor/trading.js
```

Libraries bundled: @nktkas/hyperliquid (MIT), viem (MIT) and their dependencies.
