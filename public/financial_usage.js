/* Shared structural validation and display of Antigravity
   native AI-credit balances and the ChatGPT account's plan price. Money (minor units) and credits (native credit units) never mix. */
(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.FinancialUsage=factory();})(typeof self!=='undefined'?self:this,function(){
  'use strict';
  // ChatGPT.app 26.1016.62342 Usage & billing "Your plan" names (settings.usage.plan.free/.go/.plus and
  // settings.usage.plan.pro.numberedTiers "ChatGPT {plan, select, prolite {Pro 100} pro {Pro 200} promax {Pro 500}}":
  // fixed SKU names, not prices). A plan not listed has no plan row (lib/chatgpt_account_plan_cache.js).
  var CHATGPT_PLAN_LABELS=Object.freeze({free:'ChatGPT Free',go:'ChatGPT Go',plus:'ChatGPT Plus',prolite:'ChatGPT Pro 100',pro:'ChatGPT Pro 200',promax:'ChatGPT Pro 500'});
  var CHATGPT_PLAN_BINDINGS=['conversation-catalog-account-user','cloud-thread-account','rollout-creator-account-user'];
  var AGY_FRONTENDS={'agy-app':'Antigravity app','agy-ide':'Antigravity IDE','agy-plugin':'Antigravity Cursor plugin','agy-cli':'Antigravity CLI'};
  var AGY_CREDIT_TYPES={GOOGLE_ONE_AI:'Available AI credits'};
  // Each Antigravity balance source: its one native field, the frontends it serves and its reading's serving limit.
  // The app/IDE/plugin language servers' GetUserStatus is reread every 60 s and serves 75 s; the CLI's
  // loadCodeAssist paidTier balance rides the CLI quota read and serves as long as that reading (5 min).
  var AGY_SOURCES={
    'agy-native-user-status':{field:'userStatus.userTier.availableCredits.creditAmount',frontends:['agy-app','agy-ide','agy-plugin'],maxAgeMs:75000},
    'agy-cli-native-account-quota':{field:'loadCodeAssist.paidTier.availableCredits.creditAmount',frontends:['agy-cli'],maxAgeMs:300000}
  };
  function agySource(raw){return raw&&Object.prototype.hasOwnProperty.call(AGY_SOURCES,raw.source)?AGY_SOURCES[raw.source]:null;}
  function nonNegativeInteger(value){return Number.isSafeInteger(value)&&value>=0;}
  function localAgyScope(raw){
    return raw&&raw.quota_scope==='current-local-native-sign-in'
      &&!['host','remote_host','remoteHost','source_host','sourceHost','hostId','host_id'].some(function(k){return !!raw[k];})
      &&['execution_route','executionRoute','execution_source','executionSource'].every(function(k){return raw[k]===undefined||raw[k]===''||raw[k]==='local';});
  }
  // Antigravity GetUserStatus userTier.availableCredits (app, IDE, Cursor plugin) or the CLI's loadCodeAssist
  // paidTier.availableCredits: an explicit native balance only. Neither source states an allowance, consumption,
  // period or price; a legitimate explicit zero stays zero. A source serves only its own frontends and field.
  function normalizeAgy(raw,nowMs){
    var spec=agySource(raw);
    if(!spec||raw.version!==1||spec.frontends.indexOf(raw.frontend)<0||!localAgyScope(raw)
      ||raw.execution_account_verified!==false||!Array.isArray(raw.amounts)||!raw.amounts.length||raw.amounts.length>4
      ||!['account_id_sha256','generation_sha256'].every(function(k){return /^[a-f0-9]{64}$/.test(raw[k]||'');}))return null;
    var at=Date.parse(raw.observed_at),end=Date.parse(raw.expires_at);
    if(![at,end].every(Number.isFinite)||end<=at||end-at>spec.maxAgeMs||nowMs!==undefined&&(!Number.isFinite(nowMs)||at>nowMs||end<=nowMs))return null;
    var seen=new Set(),amounts=[];
    for(var amount of raw.amounts){var label=amount&&Object.prototype.hasOwnProperty.call(AGY_CREDIT_TYPES,amount.credit_type)?AGY_CREDIT_TYPES[amount.credit_type]:null;
      var minimum=amount&&Object.prototype.hasOwnProperty.call(amount,'minimum_for_usage');
      if(!label||seen.has(amount.credit_type)||amount.kind!=='balance'||amount.native_kind!=='ai-credits'||amount.label!==label
        ||amount.native_field!==spec.field||amount.unit!=='credits'||!nonNegativeInteger(amount.value)
        ||minimum&&!nonNegativeInteger(amount.minimum_for_usage)||'currency' in amount||'decimal_places' in amount||'value_minor' in amount)return null;
      seen.add(amount.credit_type);
      var row={kind:'balance',native_kind:'ai-credits',credit_type:amount.credit_type,label:label,native_field:amount.native_field,value:amount.value,unit:'credits'};
      if(minimum)row.minimum_for_usage=amount.minimum_for_usage;amounts.push(row);
    }
    return {version:1,source:raw.source,frontend:raw.frontend,quota_scope:raw.quota_scope,execution_account_verified:false,observed_at:raw.observed_at,
      expires_at:raw.expires_at,account_id_sha256:raw.account_id_sha256,generation_sha256:raw.generation_sha256,amounts:amounts};
  }
  // The ChatGPT account's plan price as its Usage & billing page states it: one monthly list price of the
  // account's plan, bound to the task's conversation/thread account, observed at its sources' oldest Date.
  function normalizeChatGptPlan(raw,nowMs){
    if(raw.version!==1||raw.quota_scope!=='account'||CHATGPT_PLAN_BINDINGS.indexOf(raw.account_binding)<0
      ||!['account_id_sha256','generation_sha256'].every(function(k){return /^[a-f0-9]{64}$/.test(raw[k]||'');})
      ||['host','remote_host','execution_route','execution_account_verified','expires_at'].some(function(k){return Object.prototype.hasOwnProperty.call(raw,k);})
      ||!Array.isArray(raw.amounts)||raw.amounts.length!==1)return null;
    var at=Date.parse(raw.observed_at);
    if(!Number.isFinite(at)||at<=0||nowMs!==undefined&&(!Number.isFinite(nowMs)||at>nowMs+60000))return null;
    var amount=raw.amounts[0],plan=amount&&/^currency_config\.(free|go|plus|prolite|pro|promax)\.month\.amount$/.exec(amount.native_field||'');
    if(!plan||amount.kind!=='price'||amount.native_kind!=='plan-monthly-price'||amount.label!==CHATGPT_PLAN_LABELS[plan[1]]
      ||!nonNegativeInteger(amount.value_minor)||amount.value_minor>2147483647||!Number.isSafeInteger(amount.decimal_places)
      ||amount.decimal_places<0||amount.decimal_places>4||typeof amount.currency!=='string'||!/^[A-Z]{3}$/.test(amount.currency))return null;
    return {version:1,source:raw.source,quota_scope:'account',account_binding:raw.account_binding,observed_at:raw.observed_at,
      account_id_sha256:raw.account_id_sha256,generation_sha256:raw.generation_sha256,amounts:[{kind:'price',native_kind:'plan-monthly-price',
        label:amount.label,native_field:amount.native_field,value_minor:amount.value_minor,decimal_places:amount.decimal_places,currency:amount.currency}]};
  }
  // The page's own formatting: a currency with the stated digits, whole amounts without trailing zeros ("$200").
  function chatGptPrice(amount){
    var value=amount.value_minor/Math.pow(10,amount.decimal_places);
    try{return new Intl.NumberFormat('en-US',{style:'currency',currency:amount.currency,currencyDisplay:'narrowSymbol',trailingZeroDisplay:'stripIfInteger',
      minimumFractionDigits:amount.decimal_places,maximumFractionDigits:amount.decimal_places}).format(value);}
    catch(e){var digits=String(amount.value_minor).padStart(amount.decimal_places+1,'0'),cut=digits.length-amount.decimal_places,fraction=digits.slice(cut);
      return digits.slice(0,cut)+(amount.decimal_places&&!/^0+$/.test(fraction)?'.'+fraction:'')+' '+amount.currency;}
  }
  // Claude CLI's native prepaid/credits amount: USD integer cents for the
  // current source sign-in. This is neither a quota cap nor execution billing.
  function normalizeClaudePrepaid(raw,nowMs){
    if(raw.version!==1||raw.execution_account_verified!==false
      ||raw.quota_scope!=='current-local-native-sign-in'||Object.prototype.hasOwnProperty.call(raw,'host')||Object.prototype.hasOwnProperty.call(raw,'execution_route')
      ||['remote_host','remoteHost','source_host','sourceHost','origin_host','execution_host','account_binding','native_cycle_start','native_cycle_end','period','parent_id','agent_id','child_id'].some(function(k){return Object.prototype.hasOwnProperty.call(raw,k);})
      ||!['account_id_sha256','generation_sha256'].every(function(k){return /^[a-f0-9]{64}$/.test(raw[k]||'');})
      ||!Array.isArray(raw.amounts)||raw.amounts.length!==1)return null;
    var at=Date.parse(raw.observed_at),end=Date.parse(raw.expires_at),a=raw.amounts[0];
    if(![at,end].every(Number.isFinite)||end<=at||end-at>750000||nowMs!==undefined&&(!Number.isFinite(nowMs)||at>nowMs||end<=nowMs)
      ||!a||a.kind!=='balance'||a.native_kind!=='prepaid-usage-credits'||a.label!=='Usage credits balance'
      ||a.native_field!=='prepaid/credits.amount'||!nonNegativeInteger(a.value_minor)||a.decimal_places!==2||a.currency!=='USD'
      ||['value','unit','period','minimum_for_usage','not_set'].some(function(k){return Object.prototype.hasOwnProperty.call(a,k);}))return null;
    return {version:1,source:raw.source,quota_scope:raw.quota_scope,execution_account_verified:false,observed_at:raw.observed_at,
      expires_at:raw.expires_at,account_id_sha256:raw.account_id_sha256,generation_sha256:raw.generation_sha256,
      amounts:[{kind:a.kind,native_kind:a.native_kind,label:a.label,native_field:a.native_field,value_minor:a.value_minor,decimal_places:2,currency:'USD'}]};
  }
  function normalize(raw,nowMs){
    if(raw&&raw.source==='claude-native-prepaid-balance')return normalizeClaudePrepaid(raw,nowMs);
    if(agySource(raw))return normalizeAgy(raw,nowMs);
    if(raw&&raw.source==='chatgpt-account-plan-cache')return normalizeChatGptPlan(raw,nowMs);
    return null;
  }
  function lines(raw,nowMs){var value=normalize(raw,nowMs);if(!value)return[];
    if(value.source==='chatgpt-account-plan-cache')return value.amounts.map(function(amount){return 'Plan: '+amount.label+' · '+chatGptPrice(amount)+' / month';});
    if(agySource(value))return value.amounts.map(function(amount){
      return amount.label+': '+amount.value+' credits'+(amount.minimum_for_usage!==undefined?' (native minimum for use '+amount.minimum_for_usage+')':'');});
    return value.amounts.map(function(amount){var digits=String(amount.value_minor).padStart(3,'0');return amount.label+': $'+digits.slice(0,-2)+'.'+digits.slice(-2);});}
  function scopeText(raw){var value=normalize(raw);if(!value)return'';
    if(value.source==='claude-native-prepaid-balance')return 'current local Claude sign-in';
    if(value.source==='chatgpt-account-plan-cache')return'ChatGPT account';
    return agySource(value)?'current local '+AGY_FRONTENDS[value.frontend]+' sign-in':'';}
  return {normalize:normalize,lines:lines,scopeText:scopeText,localAgyScope:localAgyScope,CHATGPT_PLAN_LABELS:CHATGPT_PLAN_LABELS};
});
