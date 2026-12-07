/** Shared formatter instances; constructing Intl formatters per token is costly on phones. */
export const mobileTimestampsScript = String.raw`
const mobileTimestampFormats={
 clock:new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}),
 day:new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'}),
 full:new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}),
};
`;
