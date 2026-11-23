import {build} from 'esbuild';
import {copyFile,writeFile} from 'node:fs/promises';
await build({
  stdin:{contents:"export {startRegistration,startAuthentication} from '@simplewebauthn/browser';",resolveDir:process.cwd(),sourcefile:'passkeys-entry.js'},
  bundle:true,format:'esm',platform:'browser',target:['safari16.4'],minify:true,
  outfile:'public/vendor/passkeys.js',legalComments:'eof'
});
console.log('Built the pinned passkey browser library locally.');
await build({
  stdin:{contents:"export {createChart,LineSeries,CandlestickSeries,HistogramSeries} from 'lightweight-charts';",resolveDir:process.cwd(),sourcefile:'charts-entry.js'},
  bundle:true,format:'esm',platform:'browser',target:['safari16.4'],minify:true,
  outfile:'public/vendor/charts.js',legalComments:'eof'
});
await copyFile('node_modules/lightweight-charts/LICENSE','public/vendor/lightweight-charts-LICENSE.txt');
// The pinned npm package omits NOTICE. Preserve its upstream notice verbatim:
// https://github.com/tradingview/lightweight-charts/blob/v5.3.0/NOTICE
await writeFile('public/vendor/lightweight-charts-NOTICE.txt','TradingView Lightweight Charts™\nCopyright (с) 2025 TradingView, Inc. https://www.tradingview.com/\n');
console.log('Built the pinned TradingView chart library locally with its license and notice.');
