import {ReviewError} from './errors.mjs';
import {AlpacaError} from './alpaca.mjs';
const stages=new Set(['PREFLIGHT','CONFIGURATION_WRITE','VERIFY','PERSIST','STATUS']);
const codes=new Set(['BROKER_REJECTED','INVALID_RESPONSE','TIMEOUT','TRANSPORT_ERROR','REDIRECT_BLOCKED','ACCOUNT_MISMATCH','DEPLOYMENT_GATE','ACCOUNT_INELIGIBLE','CASH_ONLY_NOT_CONFIRMED','SHORTING_NOT_CONFIRMED','SHORT_EQUITY','ACTIVATION_REQUIRED','NOT_CONFIGURED','CLOCK_UNAVAILABLE','UNAVAILABLE']);
// Never expose an exception message, broker body, request, account or credential.
export function sanitizeActivationDiagnostic(value){
 if(!value||!stages.has(value.stage)||!codes.has(value.code))return null;
 const status=value.brokerStatus;
 if(status!==null&&(!Number.isInteger(status)||status<400||status>599))return null;
 return {stage:value.stage,code:value.code,brokerStatus:status};
}
export function activationFailure(stage,cause){
 const trusted=cause instanceof ReviewError||cause instanceof AlpacaError;
 const error=new ReviewError(cause instanceof ReviewError?cause.status:503,'Account setting changes could not be confirmed. Refresh before trying again.');
 error.activationDiagnostic={stage:stages.has(stage)?stage:'STATUS',code:trusted&&codes.has(cause.code)?cause.code:'UNAVAILABLE',
  brokerStatus:cause instanceof AlpacaError&&Number.isInteger(cause.status)&&cause.status>=400&&cause.status<=599?cause.status:null};
 return error;
}
