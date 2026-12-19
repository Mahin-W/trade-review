
// Server-owned classifications, never supplied by a proposal. Unknown holdings
// count against every sector cap; unknown purchases are rejected. This bounded
// initial universe is a risk policy, not a recommendation or a stock ranking.
const groups={
 technology:'AAPL MSFT NVDA AVGO AMD INTC MU CSCO ORCL CRM ADBE IBM QCOM TXN AMAT LRCX KLAC ASML TSM CRWD DDOG DELL ESTC FROG FTNT HPE PAYC TEAM PANW PLTR NOW SNOW NET ADI XLK VGT',
 communication:'GOOG GOOGL META NFLX DIS FOXA GSAT T VZ TMUS XLC VOX',
 discretionary:'AMZN TSLA HD LOW MCD SBUX BKNG NKE XLY VCR',
 staples:'WMT COST PG KO PEP PM MO KMB CL GIS CPB XLP VDC',
 financials:'JPM BAC WFC C GS MS V MA AXP BLK SCHW BPOP CFR SLF ARCC CB TRV TFC PNC USB MET PRU',
 healthcare:'JNJ UNH LLY ABBV MRK PFE AMGN GILD TMO ABT CORT GH ILMN TECH TWST TXG XLV VHT',
 industrials:'CAT DE GE RTX LMT UNP UPS BA HON FDX CSX NSC XLI VIS',
 utilities:'AEE AES EVRG FTS NEE DUK SO XLU VPU',
 real_estate:'AMH EGP SPG PLD WELL EQIX XLRE VNQ',
 energy:'XOM CVX COP SLB HAL EOG XLE XOP MPC VLO PSX',
 materials:'LIN APD FCX NEM XLB VAW',
 diversified_equity:'SPY VOO IVV VTI QQQ DIA IWM VT',
 government_bonds:'SGOV SHY IEF TLT',
 gold:'GLD IAU'
};
const etfGroups=new Set(['diversified_equity','government_bonds','gold']);
const etfSymbols=new Set(['XLU','VPU','XLE','XOP','XLP','VDC','XLRE','VNQ','XLY','VCR','XLI','VIS','XLB','VAW','XLK','VGT','XLV','VHT','XLC','VOX']);
export const ALLOWED_ASSETS=Object.freeze(Object.fromEntries(Object.entries(groups).flatMap(([sector,symbols])=>symbols.split(' ').map(symbol=>[symbol,Object.freeze({sector,kind:etfGroups.has(sector)||etfSymbols.has(symbol)?'unleveraged_etf':'equity',leveraged:false})]))));
