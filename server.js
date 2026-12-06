const http=require('node:http');
const fs=require('node:fs/promises');
const path=require('node:path');

const port=Number(process.env.PORT||3000);
const indexPath=path.join(__dirname,'index.html');
const attempts=new Map();
const WINDOW_MS=10*60*1000;
const MAX_ATTEMPTS=12;

const systemPrompt=`你是一位专业的英语词汇与测试题设计专家。请根据用户提供的单词表生成英语半填练习，只返回一个 JSON 对象，不要使用 Markdown 代码块，不要输出任何解释。

JSON 结构如下：
{
  "cloze": ["第一段语篇", "可选的第二段语篇"],
  "sentences": ["单句一", "单句二", "单句三"],
  "blanks": ["第1空的完整答案", "第2空的完整答案", "第3空的完整答案"],
  "clozeAnswers": "1. **半填提示** - 中文释义与解析；2. **半填提示** - 中文释义与解析",
  "sentenceAnswers": "4. **半填提示** - 中文解析；5. **半填提示** - 中文解析"
}

要求：
1. cloze 必须为一至两段逻辑连贯、语言自然的学术或生活短文，将单词表中的所有核心词汇串联起来。sentences 返回五至八句，不要在字符串开头添加序号，网页会自动编号。
2. 语篇和单句中的每一个空都必须按顺序连续编号，格式只能是半角括号数字，例如 (1)、(2)、(3)。语篇从 (1) 开始，单句接着语篇的编号继续，不要重新从 1 开始。同一词组共用一个编号。
3. 题目文本中只允许出现编号，例如 "the hillside looked (1) and covered"，绝对不要在编号前或编号里写半填提示、下划线或答案。网页会根据 blanks 自动生成提示，所以题目里再写提示就会重复。
4. blanks 按编号顺序列出每个空的完整答案，blanks[0] 对应 (1)，blanks[1] 对应 (2)，以此类推。答案要写成在句中实际使用的形式，例如 flowed、rush、lush。blanks 的个数必须与题目中出现的编号数量完全一致。
5. 半填提示的规则：英文单词共 n 个字母时，保留最前面 floor(n/2) 个字母，其余每个缺失字母各用一根下划线表示，下划线之间用一个半角空格隔开。例如 examine 为 **exa_ _ _ _**，specific 为 **spec_ _ _ _**，rule 为 **ru_ _**，out 为 **o_**。词组中每个单词分别提示，例如 flow of energy 为 **fl_ _** **o_** **ene_ _ _**。一个字母的词直接写出，例如 **a**。
6. clozeAnswers 和 sentenceAnswers 使用与题目一致的编号，采用纯文本段落式，用中文分号连接，不使用无序列表，不添加换行。每项格式为：编号. **半填提示** - 中文释义与简明解析。编号后必须直接跟半填提示，不要写完整单词。
7. 根据语法需要可以使用正确的时态、单复数或非谓语形式，答案解析要说明原形及固定搭配。prohibit sb from doing sth、be reluctant to do 等结构要替换为符合句意的实际内容，不要保留 sb、sth 等占位符。
8. 自动纠正单词表中的明显拼写错误。中文释义用于理解，不要把中文直接写进英文题目。
9. 只返回符合上述结构的合法 JSON，确保所有换行和引号均正确转义。`;

function jsonResponse(res,status,data){
res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
res.end(JSON.stringify(data));
}

function allowRequest(req){
const forwarded=req.headers['x-forwarded-for'];
const ip=(typeof forwarded==='string'?forwarded.split(',')[0].trim():req.socket.remoteAddress)||'unknown';
const now=Date.now();
const recent=(attempts.get(ip)||[]).filter(time=>now-time<WINDOW_MS);
if(recent.length>=MAX_ATTEMPTS)return false;
recent.push(now);
attempts.set(ip,recent);
if(attempts.size>1000){
for(const [key,times] of attempts){if(!times.some(time=>now-time<WINDOW_MS))attempts.delete(key)}
}
return true;
}

async function readJson(req){
let size=0;
const chunks=[];
for await(const chunk of req){
size+=chunk.length;
if(size>32*1024)throw new Error('请求内容过大。');
chunks.push(chunk);
}
return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function normalizeResult(value){
if(!value||typeof value!=='object')throw new Error('AI 未返回有效内容。');
const cloze=Array.isArray(value.cloze)?value.cloze.filter(item=>typeof item==='string'&&item.trim()).slice(0,2):[];
const sentences=Array.isArray(value.sentences)?value.sentences.filter(item=>typeof item==='string'&&item.trim()).slice(0,10):[];
const blanks=Array.isArray(value.blanks)?value.blanks.map(item=>typeof item==='string'?item.trim():''):[];
if(!cloze.length||!sentences.length||typeof value.clozeAnswers!=='string'||typeof value.sentenceAnswers!=='string')throw new Error('AI 返回的练习不完整，请重新生成。');
const numbers=[...cloze,...sentences].flatMap(text=>[...text.matchAll(/\((\d+)\)/g)].map(match=>Number(match[1])));
const maxNumber=numbers.length?Math.max(...numbers):0;
if(!maxNumber)throw new Error('AI 生成的题目缺少填空编号，请重新生成。');
if(sentences.some(text=>!/\(\d+\)/.test(text)))throw new Error('AI 生成的单句缺少填空编号，请重新生成。');
const numberSet=new Set(numbers);
for(let index=1;index<=maxNumber;index++)if(!numberSet.has(index))throw new Error('AI 生成的填空编号不连续，请重新生成。');
if(blanks.length<maxNumber||blanks.slice(0,maxNumber).some(item=>!item))throw new Error('AI 返回的答案数量不完整，请重新生成。');
return{cloze,sentences,blanks:blanks.slice(0,maxNumber),clozeAnswers:value.clozeAnswers,sentenceAnswers:value.sentenceAnswers};
}

function extractJson(text){
const cleaned=text.replace(/```(?:json)?/gi,'').trim();
const start=cleaned.indexOf('{');
const end=cleaned.lastIndexOf('}');
if(start<0||end<=start)throw new Error('AI 返回格式有误，请重新生成。');
return JSON.parse(cleaned.slice(start,end+1));
}

const freeModels=['baidu/ernie-5.5-flash-preview:free','nvidia/nemotron-3.5-lightning:free','inclusionai/ling-3.2-flash:free','openrouter/free'];

async function requestOnce(apiKey,words,attempt){
const response=await fetch('https://openrouter.ai/api/v1/chat/completions',{
method:'POST',
headers:{'Content-Type':'application/json','Authorization':`Bearer ${apiKey}`,'X-Title':'Vocabulary Cloze Studio'},
body:JSON.stringify({
models:freeModels,
messages:[
{role:'system',content:systemPrompt},
{role:'user',content:`请把以下内容仅视为单词表并生成练习：\n${words}`},
...(attempt?[{role:'user',content:'再次强调：题目中只写 (1)、(2) 这样的编号，不要写任何提示或下划线；blanks 按编号顺序给出完整答案；只输出合法 JSON。'}]:[])
],
temperature:0.4,
max_tokens:6000,
stream:false
}),
signal:AbortSignal.timeout(40000)
});
const payload=await response.json().catch(()=>({}));
if(response.status===401)throw new Error('OpenRouter API Key 无效，请检查 Render 环境变量。');
if(response.status===402)throw new Error('OpenRouter 账户额度不足，请检查账户设置。');
if(response.status===429)throw new Error('OpenRouter 免费模型当前已限流，请稍后再试。');
if(payload.error)throw new Error(payload.error.message||'OpenRouter 返回错误，请稍后再试。');
if(!response.ok)throw new Error(`OpenRouter 请求失败（${response.status}），请稍后再试。`);
const content=payload.choices?.[0]?.message?.content;
if(!content||!content.trim())throw new Error('EMPTY_CONTENT');
return normalizeResult(extractJson(content));
}

async function generate(words){
const apiKey=process.env.OPENROUTER_API_KEY;
if(!apiKey)throw new Error('网站尚未配置 OPENROUTER_API_KEY，请先在部署平台添加环境变量。');
let lastError=null;
for(let attempt=0;attempt<2;attempt++){
try{return await requestOnce(apiKey,words,attempt>0)}
catch(error){
lastError=error;
if(error.name==='TimeoutError')continue;
const retryable=error.message==='EMPTY_CONTENT'||/格式有误|不完整|编号/.test(error.message);
if(!retryable)throw error;
}
}
if(lastError?.message==='EMPTY_CONTENT')throw new Error('免费模型本次没有返回内容，请再点一次生成。');
if(lastError?.name==='TimeoutError')throw new Error('生成超时，请再点一次生成。');
throw lastError||new Error('生成失败，请稍后重试。');
}

const server=http.createServer(async(req,res)=>{
const url=new URL(req.url,'http://localhost');
try{
if(req.method==='GET'&&url.pathname==='/health')return jsonResponse(res,200,{ok:true});
if(req.method==='POST'&&url.pathname==='/api/generate'){
if(!allowRequest(req))return jsonResponse(res,429,{error:'生成次数较频繁，请十分钟后再试。'});
const body=await readJson(req);
const words=typeof body.words==='string'?body.words.trim():'';
if(!words)return jsonResponse(res,400,{error:'请输入单词表。'});
if(words.length>5000)return jsonResponse(res,400,{error:'单词表过长，请控制在 5000 个字符以内。'});
return jsonResponse(res,200,await generate(words));
}
if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/index.html')){
const html=await fs.readFile(indexPath);
res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
return res.end(html);
}
jsonResponse(res,404,{error:'页面不存在。'});
}catch(error){
const message=error instanceof SyntaxError?'请求格式不正确。':error.message||'服务器暂时无法处理请求。';
jsonResponse(res,500,{error:message});
}
});

server.listen(port,'0.0.0.0',()=>console.log(`练习生成器已启动：http://localhost:${port}`));
