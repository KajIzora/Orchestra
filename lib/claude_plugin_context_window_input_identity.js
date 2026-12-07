'use strict';
const crypto=require('node:crypto');
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
// The native inline paste formatter adds exactly two leading LFs, a
// session-derived ID and one LF after the closing delimiter. Other text stays
// byte-exact. This shape occurs in Plugin stdin/replay and CLI bracketed paste.
// Multiple/partial/nested/escaped pastes, whitespace-losing transformations,
// pasted_content attachments and nontext content remain unqualified.
function inlinePasteInputText(fullUserText,{sessionId}={}){
 if(typeof fullUserText!=='string'||Buffer.byteLength(fullUserText)>16*1024*1024
   ||typeof sessionId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId))return null;
 const markers=fullUserText.match(/<\/?pasted_content\b/gi);
 if(markers?.length!==2||/<\\\/?pasted_content\b/i.test(fullUserText))return null;
 const match=/^([\s\S]*)\n\n<pasted_content id="([a-f0-9]{4})">\n([\s\S]+)\n<\/pasted_content id="\2">\n$/.exec(fullUserText);
 if(!match||match[2]!==sha(sessionId).slice(0,4)||match[3].length<20||match[3]!==match[3].trim())return null;
 return match[1]+match[3];
}
function qualifiedInlinePasteInputHash(fullUserText,identity){
 const text=inlinePasteInputText(fullUserText,identity);
 return text===null?null:sha(text);
}
function pluginInputHashMatches(inputHash,fullUserText,identity){
 if(typeof inputHash!=='string'||!/^[a-f0-9]{64}$/.test(inputHash)||typeof fullUserText!=='string')return false;
 return inputHash===sha(fullUserText)||inputHash===qualifiedInlinePasteInputHash(fullUserText,identity);
}
module.exports={inlinePasteInputText,qualifiedInlinePasteInputHash,pluginInputHashMatches};
