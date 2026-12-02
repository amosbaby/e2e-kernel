import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REDACTED, isSensitiveKey, parseJsonLayers, redactBody, redactDeep, redactSelector, redactText, redactUrl } from '../../src/shared/redact.ts';

// token 形态的串都在运行时拼，不写成字面量。
const jwt = 'eyJ' + 'a'.repeat(21) + '.' + 'b'.repeat(24) + '.' + 'c'.repeat(24);
const hex64 = 'ab12'.repeat(16);
const mixed42 = 'Ab1'.repeat(14);

test('token shapes are replaced', () => {
  assert.equal(redactText(`x ${jwt} y`), 'x [REDACTED] y');
  assert.equal(redactText(hex64), '[REDACTED]');
  assert.equal(redactText(`k: ${mixed42}`), 'k: [REDACTED]');
  assert.equal(redactText('Authorization: Bearer ' + 'k'.repeat(24)), 'Authorization: Bearer [REDACTED]');
});

test('ordinary identifiers survive', () => {
  const uuid = '123e4567-e89b-12d3-a456-426614174000';                       // 36 位 UUID
  const name40 = 'a' + 'b1-'.repeat(13);                                     // 40 位的会话名形态
  const selector = '[data-testid="order-list-row-action-button-primary-large-variant"]';
  for (const s of [uuid, name40, selector, 'order 1042 saved', 's-a41f00', '20261126-153000-s-a41f00', 'a=1'])
    assert.equal(redactText(s), s);
});

test('urls inside text, relative or absolute', () => {
  assert.equal(redactText('see /cb?code=1&auth=abc123 and http://localhost/x?sid=s9#id_token=zz9'),
    'see /cb?code=1&auth=[REDACTED] and http://localhost/x?sid=[REDACTED]#id_token=[REDACTED]');
  assert.ok(!redactText('http://user:pw9@example.com/a').includes('pw9'));
});

test('cookie strings', () => {
  assert.equal(redactText('Cookie: a=1; b=2'), 'Cookie: [REDACTED]');
  assert.equal(redactText('"theme=dark; sid=abc"'), '"theme=[REDACTED]; sid=[REDACTED]"');
});

test('redactUrl', () => {
  const r = redactUrl('http://localhost/a?access_token=abc123&page=2#state=ok&id_token=zz9');
  for (const gone of ['abc123', 'zz9']) assert.ok(!r.includes(gone));
  assert.ok(r.includes('page=2')); assert.ok(r.includes('state=ok'));
  assert.ok(!redactUrl('http://user:pw9@example.com/').includes('pw9'));
});

test('redactBody', () => {
  assert.deepEqual(JSON.parse(redactBody(`{"name":"n","password":"p1","nested":{"apiToken":"t1","note":"${jwt}"}}`, 'application/json')!),
    { name: 'n', password: '[REDACTED]', nested: { apiToken: '[REDACTED]', note: '[REDACTED]' } });
  const form = redactBody('user=u&pw=p2', 'application/x-www-form-urlencoded')!;
  assert.ok(form.includes('user=u')); assert.ok(!form.includes('p2'));
  const mp = '--b\r\nContent-Disposition: form-data; name="title"\r\n\r\nhello\r\n--b\r\nContent-Disposition: form-data; name="file"; filename="x.txt"\r\n\r\nRAWDATA\r\n--b--';
  assert.equal(redactBody(mp, 'multipart/form-data; boundary=b'), '[multipart: title, file]');
  assert.ok(redactBody('x '.repeat(2500), 'text/plain')!.endsWith('…[truncated 5000]'));
  assert.equal(redactBody(null, null), null);
});

test('isSensitiveKey', () => {
  for (const k of ['password', 'Authorization', 'x-csrf-token', 'sessionId', 'sid', 'oauth_state', 'credentials', 'X-Amz-Signature', 'pw', 'auth'])
    assert.ok(isSensitiveKey(k), k);
  for (const k of ['author', 'authors', 'session', 'sessions', 'name', 'id', 'pageUrl', 'status', 'inside', 'selector'])
    assert.ok(!isSensitiveKey(k), k);
});

test('redactDeep: sensitive keys, extra keys, skip keys', () => {
  const input = { a: { cookie: 'c1', list: [{ Authorization: 'Bearer zzz' }], ok: 'fine', n: 3 }, tenantKey: 'k',
    name: 'a'.repeat(40), runDir: '/x/' + hex64, note: hex64, url: 'http://localhost/?token=abc123' };
  assert.deepEqual(redactDeep(input, { extraKeys: ['tenantKey'], skipKeys: ['name', 'runDir'] }),
    { a: { cookie: '[REDACTED]', list: [{ Authorization: '[REDACTED]' }], ok: 'fine', n: 3 }, tenantKey: '[REDACTED]',
      name: 'a'.repeat(40), runDir: '/x/' + hex64, note: '[REDACTED]', url: 'http://localhost/?token=[REDACTED]' });
  assert.equal(redactDeep(input).name, '[REDACTED]');     // 不给跳过键时照常脱敏
  assert.equal(input.a.cookie, 'c1');                      // 不改入参
  assert.equal(redactDeep({ password: 'p' }, { skipKeys: ['password'] }).password, '[REDACTED]');   // 敏感键优先于跳过键
});

// 以下是简报之外补的边界用例。

test('REDACTED constant', () => assert.equal(REDACTED, '[REDACTED]'));

test('kernel-shaped values survive redactText', () => {
  for (const s of ['/state/runs/session/20261126-153000-s-a41f00/shots/01.jpg', 'session', 'sessions: 2', 'a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q-r-s-t-u',
    '#main > .list li:nth-child(2)', 'text=Order saved', 'http://localhost:4173/page?id=1&tab=2'])
    assert.equal(redactText(s), s);
});

test('redactText: more token and url shapes', () => {
  assert.equal(redactText('x-csrf: ' + 'f0'.repeat(16) + '.'), 'x-csrf: [REDACTED]');
  assert.equal(redactText(`a <b>${mixed42}</b>`), 'a <b>[REDACTED]</b>');
  assert.equal(redactText('/cb?acc%65ss_token=v1'), '/cb?acc%65ss_token=[REDACTED]');
  assert.equal(redactText('Set-Cookie: sid=v2; Path=/\nnext line'), 'Set-Cookie: [REDACTED]\nnext line');
  assert.ok(!redactText('git clone https://tok3n@example.com/r').includes('tok3n'));
  assert.equal(redactText('note: a=1; b=2'), 'note: a=1; b=2');      // 不是整行 cookie 形态（第一段名字里有空白）
});

test('redactText: `name: value` mid-line, quoted names, numbers, entity quotes and encoded values', () => {
  const S = 'Zq9xK';
  const leaks = [
    `login failed, password: ${S}, retry`,
    `note password:${S}`,
    `{"password": 12345678, "pin": 1}`,
    `{"pin": 1, "token": 98765}`,
    `{'password': '${S}'}`,
    `{'token':'${S}'}`,
    `token=&quot;${S}&quot;`,
    `password=&#34;${S}&#34; x`,
    `token=\\"${S}\\"`,
    `?next=%252Ftoken%253D${S}`,
    `q=%2526token%253D${S}`,
    `?next=%2Ftoken%3D${S}`,
    `a?b=1&next=%2Fcb%3Fpassword%3D${S}#x`,
    `msg Authorization: Bearer ${S}`,
  ];
  for (const s of leaks) {
    const out = redactText(s);
    assert.ok(!out.includes(S) && !out.includes('12345678') && !out.includes('98765'), `${s} -> ${out}`);
    assert.equal(redactText(out), out, `idempotent: ${s}`);
  }
  assert.equal(redactText('login failed, password: hunter, retry'), `login failed, password: ${REDACTED}, retry`);
  assert.equal(redactText(`{"qty": 1, "token": 98765}`), `{"qty": 1, "token": ${REDACTED}}`);
  assert.equal(redactText(`token=&quot;${S}&quot; next`), `token=&quot;${REDACTED}&quot; next`);
  assert.equal(redactText('msg Authorization: Bearer abc'), `msg Authorization: Bearer ${REDACTED}`);
  // 不敏感的不动：时间、端口、普通的 `名字: 值`、没编码秘密的编码值。
  for (const s of ['at 12:30 ok', 'localhost:8080', 'note: a=1; b=2', 'status: done, user: x', '?next=%2Fhome%3Fa%3D1', 'a=%41%42']) {
    assert.equal(redactText(s), s, s);
  }
  // 选择器里 `名字:伪类` 不是键值对；冒号后有空白才算。
  for (const s of ['#auth:hover', 'input.password:focus', '[name=token]:visible']) assert.equal(redactSelector(s), s, s);
  assert.equal(redactSelector('text=password: abc'), `text=password: ${REDACTED}`);
});

test('redactText: review follow-ups for `name: value`, quotes and encoded values', () => {
  const S = 'Zq9xK';
  const leaks = [
    `x token: &quot;${S}&quot;`,
    `x password: \\"${S}\\"`,
    `token=\\'\\'${S}`,
    `token=\\'a\\'${S}`,
    `token='a'${S}`,
    `xa=${S}; token:=y`,
    `next=/cb?ret=token%3D${S}`,
    `a=x%20y?n=c%3D1%3B%20b%3D${S}`,
    `a=x?n=cookie%3A%20%2C${S}`,
    `?next=%25252Ftoken%25253D${S}`,
    `token=&#x22;${S}&#x22;`,
    `?next=%ZZ%2Ftoken%3D${S}`,
    `?n=a%3D${S}AbCdEf0123456789AbCdEf012345`,
    `a=%2Fcb%3Ftoken%3Dx?token="${S}"`,
    `d=%22?pw="${S}"`,
    `a=%2Fx%3Fk%3D1?password="${S}" tail`,
    `a=%2Fcb%3Ftoken%3Dx,token="${S}"`,
    `a=%2Fcb%3Ftoken%3D?token=&quot;${S}&quot;`,
    `a=%2Fcb%3Ftoken%3D?token=\\"${S}\\"`,
    `a=%2F?token='${S} x'`,
    `x token:123456789:AAEhBP0av28${S}`,
    `x password:654321/${S}`,
    `x config.password:${S}`,
    `x #password:${S}`,
    `x password: "${S}`,
    `x token: &quot;${S}`,
    `x password: "pa"${S}`,
    `token='a';password="${S}"`,
    `token="a",password="${S}"`,
    `cfg(token="a",password="${S}")`,
    `token="a";sid="${S}"`,
    `token=&quot;&quot;token="${S}"`,
    `token=&quot;a&quot;password=&quot;${S}&quot;`,
  ];
  for (const s of leaks) {
    const out = redactText(s);
    assert.ok(!out.includes(S), `${s} -> ${out}`);
    assert.equal(redactText(out), out, `idempotent: ${s}`);
  }
  assert.equal(redactText(`x token: &quot;${S}&quot; y`), `x token: &quot;${REDACTED}&quot; y`);
  assert.equal(redactText('a token: x"y'), `a token: ${REDACTED}"y`);
  assert.equal(redactText('a token: x;y'), `a token: ${REDACTED};y`);
  for (const q of ['&quot;', '&#34;', '&#x22;', '&#X22;', '&apos;', '&#39;', '&#x27;', '&#X27;', '\\"', "\\'"]) {
    assert.equal(redactText(`token=${q}${S}${q} x`), `token=${q}${REDACTED}${q} x`, q);
  }
  assert.equal(redactSelector('form pw:checked'), 'form pw:checked');
  assert.ok(!redactUrl(`https://h.example.com/p?next=/cb?ret=token%3D${S}`).includes(S));
  for (const ct of ['text/plain', 'application/x-www-form-urlencoded']) {
    assert.ok(!redactBody(`redirect=%2Fcb%3Ftoken%3D"${S}"`, ct)!.includes(S), ct);
    assert.ok(!redactBody(`x=token%3D#${S}`, ct)!.includes(S), ct);
  }
  assert.ok(!redactUrl(`https://h.example.com/p?#t=TOKEN%3D#${S}`).includes(S));
  assert.equal(redactText(`x token:99999:${S}`), `x token:${REDACTED}`);   // 超过 65535 不是端口
  // 明显不该换的：没闭合的引号（多半是外面一段引号文本的结束引号）、host:port、自由文本里的 CSS 伪类。
  for (const s of ['label "Password: " then x', 'dial tcp auth-service:50051: refused', '.password:focus {', 'a.token:hover{color:red}']) {
    assert.equal(redactText(s), s, s);
  }
  assert.equal(redactText('connect auth:8080/health ok'), 'connect auth:8080/health ok');
  for (const s of ['label:has-text("Password: ") >> input', 'internal:label="Password: "i', 'role=textbox[name="Password: "]']) {
    assert.equal(redactSelector(s), s, s);
  }
});

test('redactUrl: a token after another `=`, and values encoded more than once', () => {
  const tok = 'Zq9xKAbCdEf0123456789AbCdEf0123456789xY';
  assert.equal(redactUrl(`https://h.example.com/a?a=b=${tok}`), `https://h.example.com/a?a=${REDACTED}`);
  assert.equal(redactUrl('https://h.example.com/a?next=%252Fcb%253Ftoken%253DZq9xK'), `https://h.example.com/a?next=${REDACTED}`);
  assert.equal(redactUrl('https://h.example.com/a?next=%2Fhome'), 'https://h.example.com/a?next=%2Fhome');
});

test('redactText new rules stay fast on adversarial input', () => {
  const inputs = ['password: '.repeat(30000), 'password:'.repeat(30000), 'a: '.repeat(30000), 'a' + ' '.repeat(1e5) + ':',
    '"password": "'.repeat(30000), "password: '" + 'a'.repeat(1e5), 'token=&quot;'.repeat(30000), 'token=&quot;' + 'a'.repeat(1e5),
    'token=\\"'.repeat(30000), '?a=%41'.repeat(30000), 'x;a=%41'.repeat(30000), '?a=%41?a=%41'.repeat(15000), 'a=' + '%2525'.repeat(30000),
    '?a=' + '%41'.repeat(50000), '-'.repeat(1e5) + ': x', ('a'.repeat(70) + ':').repeat(2000),
    "token='';pw='';".repeat(20000), 'token="a",'.repeat(30000), 'a=%2Ftoken%3Dx?token="a"'.repeat(10000)];
  // 每个输入单独限时：平方级退化在这些长度下要十几秒以上，机器忙时正常输入也可能接近 1 秒。
  for (const s of inputs) {
    const start = performance.now();
    redactText(s);
    const ms = performance.now() - start;
    assert.ok(ms < 3000, `${JSON.stringify(s.slice(0, 20))}… took ${ms.toFixed(0)}ms`);
  }
});

test('redactText stays fast on adversarial input', () => {
  const inputs = ['eyJ'.repeat(20000), 'a'.repeat(60000) + '!', '?'.repeat(30000) + '=', '&a'.repeat(30000),
    '://'.repeat(20000), '://a:' + 'b:'.repeat(30000), 'Bearer '.repeat(10000), ('A1b-'.repeat(10) + '.').repeat(5000),
    'x=1; '.repeat(20000), ' '.repeat(60000) + 'x', 'a' + '\t'.repeat(60000) + 'b',
    'a@' + 'a.'.repeat(50000), 'a%40'.repeat(30000), '@'.repeat(60000), 'a.'.repeat(50000) + '@',
    '"' + 'a'.repeat(1e5), '"token":"' + '\\'.repeat(1e5), '"token":"' + 'a'.repeat(1e5), '"token":"'.repeat(30000),
    '"a" '.repeat(30000), '"a"' + ' '.repeat(1e5), '\\"token\\":\\"'.repeat(30000), '\\"token\\":\\"' + 'a'.repeat(1e5),
    '\\"token\\":\\"' + '\\"'.repeat(60000), '\\"token\\":\\"' + '\\\\\\"'.repeat(30000), 'a:'.repeat(30000), '-'.repeat(1e5) + ':', ('a-'.repeat(20) + ':\n').repeat(30000),
    ' password="'.repeat(30000), 'password="' + 'a'.repeat(1e5), " password='".repeat(30000), 'password="' + '\\'.repeat(1e5),
    ';a'.repeat(30000), ',a'.repeat(30000), '(a'.repeat(30000), '{a'.repeat(30000), '[a'.repeat(30000), '=a'.repeat(30000)];
  const start = performance.now();
  for (const s of inputs) redactText(s);
  redactBody('Content-Disposition: x; '.repeat(20000), 'multipart/form-data; boundary=b');
  redactBody('a=' + 'Ab1+'.repeat(30000), 'application/x-www-form-urlencoded');
  redactBody('a=Ab1%2B&'.repeat(30000), 'application/x-www-form-urlencoded');
  redactBody('a=%40&'.repeat(30000), 'application/x-www-form-urlencoded');
  redactBody(JSON.stringify({ x: 'A1b+'.repeat(30000), y: 'a@' + 'a.'.repeat(30000) }), 'application/json');
  assert.ok(performance.now() - start < 2000);
});

test('redactUrl: fragment-only, encoded names, unparseable, user name only', () => {
  assert.equal(redactUrl('http://localhost/cb#access_token=t9&type=x'), 'http://localhost/cb#access_token=[REDACTED]&type=x');
  assert.equal(redactUrl('http://localhost/?acc%65ss_token=t9'), 'http://localhost/?acc%65ss_token=[REDACTED]');
  assert.equal(redactUrl('/relative?token=t9&a=1'), '/relative?token=[REDACTED]&a=1');
  assert.ok(!redactUrl('https://tok3n@example.com/').includes('tok3n'));
  assert.equal(redactUrl('http://localhost/x?a=1&b=2'), 'http://localhost/x?a=1&b=2');
  assert.ok(!redactUrl(`http://localhost/x?state=${jwt}`).includes(jwt));
});

test('redactBody: sniffing, invalid json, quotes, truncation size', () => {
  assert.equal(redactBody('{"password":"p3"}', 'text/plain;charset=UTF-8'), '{"password":"[REDACTED]"}');
  assert.ok(!redactBody('password=p4&x=1', null)!.includes('p4'));
  assert.equal(redactBody('{"password": broken', 'application/json'), '{"password": [REDACTED]');   // 无效 JSON 走自由文本，`名字: 值` 也换
  assert.equal(redactBody('[1,"ok"]', 'application/vnd.api+json'), '[1,"ok"]');
  assert.equal(redactBody('abc', 'text/plain', 2), 'ab…[truncated 3]');
  assert.equal(redactBody('', 'text/plain'), '');
});

test('redactDeep: __proto__ key and non-string leaves', () => {
  const parsed: unknown = JSON.parse('{"__proto__":{"token":"t"},"x":[null,true,1]}');
  const out = redactDeep(parsed) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(out, '__proto__')?.value, { token: '[REDACTED]' });
  assert.deepEqual(out['x'], [null, true, 1]);
  assert.equal(redactDeep('Bearer abc'), 'Bearer [REDACTED]');
  assert.equal(redactDeep({ API_KEY: 'k' }, { extraKeys: ['api_key'] }).API_KEY, '[REDACTED]');
  assert.equal(redactDeep({ myField: 'v' }, { extraKeys: ['MYFIELD'] }).myField, '[REDACTED]');   // extraKeys 不分大小写
});

// 回归：嵌套在别的参数值里的敏感参数、深层嵌套 JSON。
test('nested sensitive params inside another param value are replaced', () => {
  const v = 'V' + 'q7'.repeat(3);
  for (const out of [redactText(`see /login?next=/cb?token=${v}`), redactUrl(`http://localhost/login?next=/cb?access_token=${v}`),
    redactUrl(`http://localhost/#state=ok?id_token=${v}`), redactText(`/login?returnTo=http://localhost/cb?auth=${v}`)])
    assert.ok(!out.includes(v), out);
  assert.equal(redactText(`see /login?next=/cb?token=${v}`), 'see /login?next=/cb?token=[REDACTED]');
  assert.equal(redactText(`/x?token=ab(${v})&a=1`), '/x?token=[REDACTED]&a=1');
  assert.equal(redactText(`/x?auth={${v}}`), '/x?auth=[REDACTED]');
});

// 敏感参数的值里有 `?` 时，`?` 不结束值：值一直到 `&`、`#`、空白、`"`、`<`、`>` 或结尾。
test('a sensitive value runs past `?` to the next delimiter', () => {
  const v = 'V' + 'q7'.repeat(3);
  assert.equal(redactText(`/x?password=p?ss${v}`), '/x?password=[REDACTED]');
  assert.equal(redactText(`?token=?${v}`), '?token=[REDACTED]');
  assert.equal(redactText(`?token=a?pw=${v}&x=1`), '?token=[REDACTED]&x=1');
  // 嵌套：不敏感的值里再出现的 `?名字=` 仍单独判断
  assert.equal(redactText(`?next=/cb?token=${v}`), '?next=/cb?token=[REDACTED]');
  assert.equal(redactText(`?q=a?b&token=${v}`), '?q=a?b&token=[REDACTED]');
  assert.equal(redactText(`/x#id_token=a?${v}&state=1`), '/x#id_token=[REDACTED]&state=1');
  // 空值也换掉（失败关闭）
  assert.equal(redactText('?token='), '?token=[REDACTED]');
  assert.equal(redactText('?token=&a=1'), '?token=[REDACTED]&a=1');
  assert.equal(redactText('?token=?'), '?token=[REDACTED]');
  // 相邻的标记和标点：结束符之外的字符都算进值里，宁可多换
  assert.equal(redactText(`<a href="/x?token=${v}?y">go</a>`), '<a href="/x?token=[REDACTED]">go</a>');
  assert.equal(redactText(`see /x?token=${v}?**!… next`), 'see /x?token=[REDACTED] next');
  assert.equal(redactText(`(/x?token=${v}?) and '/y?pw=?${v}'`), "(/x?token=[REDACTED] and '/y?pw=[REDACTED]");
  assert.equal(redactText(`<p>/x?pw=${v}?</p>`), '<p>/x?pw=[REDACTED]</p>');
  assert.equal(redactText(`/x?token=a?b\t${v}`), `/x?token=[REDACTED]\t${v}`);
  // 很长的值和很多 `?`：结果对（扫描是线性的）
  assert.equal(redactText('?token=' + '?'.repeat(100_000)), '?token=[REDACTED]');
  assert.equal(redactText('?a=?'.repeat(20_000) + 'token=' + v), '?a=?'.repeat(20_000) + 'token=[REDACTED]');
});

test('deeply nested json never throws and never leaks', () => {
  for (const depth of [2000, 5000]) {
    const body = '['.repeat(depth) + '{"password":"p9"}' + ']'.repeat(depth);
    const out = redactBody(body, 'application/json')!;
    assert.ok(!out.includes('p9'));
    assert.doesNotThrow(() => redactDeep(JSON.parse(body)));
  }
  const deepObj = '{"a":'.repeat(3000) + '"' + 'f0'.repeat(4) + '"' + '}'.repeat(3000);
  assert.ok(!redactBody(deepObj, null)!.includes('f0f0f0f0'));
});

// 新规则的测试值都在运行时拼，不写成字面量。
const b64Std = 'Ab1+Cd2/'.repeat(5) + 'Ef3+';                              // 44 位，标准 base64 字符，含 + 和 /
const b64Enc = encodeURIComponent(b64Std);

test('e-mail addresses, plain and percent-encoded', () => {
  assert.equal(redactText('contact ann.lee+x@example.com now'), 'contact [REDACTED] now');
  assert.equal(redactText('a%40b.example.com'), '[REDACTED]');
  assert.equal(redactText('to=u%40example.com&x=1'), 'to=[REDACTED]&x=1');
  assert.equal(redactText('mail ann@example.com.'), 'mail [REDACTED].');
  for (const s of ['@types/node', 'lodash@4.17.21', 'version 1.65.1', 'author: Ann', 'user@host', 'a @ b.example.com'])
    assert.equal(redactText(s), s);
  assert.equal(redactText('http://usr7:pw9@example.com/a'), 'http://[REDACTED]@example.com/a');   // 用户名也不留
});

test('free-text secrets: name=value, json pairs, header lines', () => {
  assert.equal(redactText('password=hunter-x 和后文'), 'password=[REDACTED] 和后文');
  assert.equal(redactText('login failed (password=hunter-x) ok'), 'login failed (password=[REDACTED] ok');   // 值到空白才结束，多换掉一个 `)`
  assert.equal(redactText('note a=1; pwd=hunter-x b=2'), 'note a=1; pwd=[REDACTED] b=2');
  assert.equal(redactText('{"token":"v1","ok":1}'), '{"token":"[REDACTED]","ok":1}');
  assert.equal(redactText('\'"token" : "v\\"q"\' x'), '\'"token" : "[REDACTED]"\' x');
  assert.equal(redactText('{"a":"1","api_key":"k\\\\","b":"2"}'), '{"a":"1","api_key":"[REDACTED]","b":"2"}');
  assert.equal(redactText('{"author":"Ann","note":"x"}'), '{"author":"Ann","note":"x"}');
  assert.equal(redactText('X-Api-Key: v1'), 'X-Api-Key: [REDACTED]');
  assert.equal(redactText('  x-api-key:v1\nnext: ok'), '  x-api-key: [REDACTED]\nnext: ok');
  assert.equal(redactText('Authorization: Basic v1'), 'Authorization: Basic [REDACTED]');
  assert.equal(redactText('Authorization: Digest username="a", response="b"'), 'Authorization: [REDACTED]');
  assert.equal(redactText('Cookie: a=1; b=2'), 'Cookie: [REDACTED]');
  for (const s of ['author: Ann', 'Content-Type: application/json', 'note: a=1; b=2', 'Authors: Ann'])
    assert.equal(redactText(s), s);
});

test('json pairs fail closed when the closing quote is missing', () => {
  const out = redactText('{"token":"abc');
  assert.ok(!out.includes('abc'));
  assert.equal(out, '{"token":"[REDACTED]');
  assert.ok(!redactText('before {"token":"abc"x, "next":"y').includes('abc'));
  assert.equal(redactText('{"token":"v","b":"keep"}'), '{"token":"[REDACTED]","b":"keep"}');   // 找到了就从结束引号之后继续
});

test('json pairs in the doubly encoded shape', () => {
  const out = redactText('{\\"token\\":\\"v\\",\\"b\\":\\"keep\\"}');
  assert.ok(!out.includes('v\\"'));
  assert.equal(out, '{\\"token\\":\\"[REDACTED]\\",\\"b\\":\\"keep\\"}');
  assert.equal(redactText('{\\"token\\":\\"a\\\\\\"b\\",\\"c\\":1}'), '{\\"token\\":\\"[REDACTED]\\",\\"c\\":1}');
});

test('redactBody: form values are decoded before judging and never written back', () => {
  const out = redactBody(`ids=%5B%22u%40example.com%22%5D&state=${b64Enc}&n=1`, 'application/x-www-form-urlencoded');
  assert.equal(out, 'ids=[REDACTED]&state=[REDACTED]&n=1');
  assert.ok(!out!.includes('example.com'));
  assert.equal(redactBody('ids=u%40example.com', null), 'ids=[REDACTED]');
  assert.equal(redactBody('q=a+b&r=hello%20world', 'application/x-www-form-urlencoded'), 'q=a+b&r=hello%20world');
});

test('redactBody: whole-value tokens in unencoded, + containing and JSON shapes', () => {
  assert.equal(redactBody(`state=${b64Std}`, 'application/x-www-form-urlencoded'), 'state=[REDACTED]');
  assert.equal(redactBody(`state=${b64Std}=`, null), 'state=[REDACTED]');
  assert.equal(redactBody(JSON.stringify({ x: b64Std, k: 'v' }), 'application/json'), '{"x":"[REDACTED]","k":"v"}');
  assert.equal(redactUrl(`http://localhost/x?s=${b64Enc}&a=1`), 'http://localhost/x?s=[REDACTED]&a=1');
  assert.equal(redactDeep({ x: b64Std }).x, REDACTED);
});

test('whole-value token rule leaves paths and ordinary values alone', () => {
  const path = '/api/v2/Accounts/Settings/Profile2Overview';
  assert.equal(redactDeep({ p: path }).p, path);
  assert.equal(redactBody(`next=${path}`, 'application/x-www-form-urlencoded'), `next=${path}`);
  assert.equal(redactBody(`next=${encodeURIComponent(path)}`, 'application/x-www-form-urlencoded'), `next=${encodeURIComponent(path)}`);
  assert.equal(redactDeep({ p: '//cdn/Accounts/Settings/Profile2Overview/x' }).p, '//cdn/Accounts/Settings/Profile2Overview/x');
  assert.equal(redactDeep({ p: 'x/' + path }).p, 'x/' + path);                     // 含 // 的不算
  assert.equal(redactDeep({ p: 'Short1Value' }).p, 'Short1Value');
  assert.equal(redactDeep({ p: 'g'.repeat(40) }).p, 'g'.repeat(40));              // 没有大写和数字
  assert.equal(redactUrl(`http://localhost${path}?next=${path}`), `http://localhost${path}?next=${path}`);
});

test('quoted parameter values: only the content between the quotes is replaced', () => {
  assert.equal(redactText('password="a b" ok'), 'password="[REDACTED]" ok');
  assert.equal(redactText('password="hunter2X" ok'), 'password="[REDACTED]" ok');
  assert.equal(redactText("data-token='v1' ok"), "data-token='[REDACTED]' ok");
  assert.equal(redactText('/cb?token="v1"&a=1'), '/cb?token="[REDACTED]"&a=1');
  assert.equal(redactText('password="a\\"b c" ok'), 'password="[REDACTED]" ok');
  assert.equal(redactText('password="a b" pwd="c d"'), 'password="[REDACTED]" pwd="[REDACTED]"');
  assert.ok(!redactText('password="abc').includes('abc'));          // 没有结束引号：换到串尾
  assert.ok(!redactText("password='abc d").includes('abc'));
  assert.equal(redactText('note="a b" ok'), 'note="a b" ok');       // 名字不敏感
});

test('sensitive header lines: non-ascii, symbol-only, line separators, underscores', () => {
  assert.equal(redactText('Password: \u043f\u0430\u0440\u043e\u043b\u044c'), 'Password: [REDACTED]');
  assert.equal(redactText('X-Api-Key: !@#$%^&*()'), 'X-Api-Key: [REDACTED]');
  assert.equal(redactText('Cookie:'), 'Cookie: [REDACTED]');
  assert.equal(redactText('X-Api-Key: v1\u2028tail'), 'X-Api-Key: [REDACTED]');
  assert.equal(redactText('X-Api-Key: v1\u2029tail'), 'X-Api-Key: [REDACTED]');
  assert.equal(redactText('api_key: v1'), 'api_key: [REDACTED]');
  assert.equal(redactText('client_secret: v1\nok: 1'), 'client_secret: [REDACTED]\nok: 1');
  assert.equal(redactText('Authorization: Bearer [REDACTED]'), 'Authorization: Bearer [REDACTED]');
});

test('redactSelector: an unquoted attribute value ends at its closing bracket, so the rest of the selector survives', () => {
  assert.equal(redactSelector('[data-auth=primary][type=button]'), `[data-auth=${REDACTED}][type=button]`);
  assert.equal(redactSelector('div[data-token-state=ready] > span'), `div[data-token-state=${REDACTED}] > span`);
  assert.equal(redactSelector('[data-auth="primary"][type=button]'), `[data-auth=${REDACTED}][type=button]`);
  assert.equal(redactSelector('input[type=password]'), 'input[type=password]');
  assert.equal(redactSelector(`text=${jwt}`), `text=${REDACTED}`);
  // 值里成对的方括号算值的一部分：已脱敏的结果再过一遍不变，`[REDACTED]` 后面藏的东西也一起换掉。
  for (const sel of ['[data-auth=primary][type=button]', '[token=a[b]c]', '[token=[REDACTED]tail][x=1]']) {
    const once = redactSelector(sel);
    assert.equal(redactSelector(once), once, sel);
  }
  assert.equal(redactSelector('[token=[REDACTED]tail][x=1]'), `[token=${REDACTED}][x=1]`);
  // CSS 转义：反斜杠连同下一个字符算进值，`\\]` 不结束值。
  assert.equal(redactSelector('[data-token=ab\\]cd][x=1]'), `[data-token=${REDACTED}][x=1]`);
  assert.equal(redactSelector('[token=a\\[b][x=1]'), `[token=${REDACTED}][x=1]`);
  assert.equal(redactSelector('[token=a\\'), `[token=${REDACTED}`);
  for (const esc of [' ', '"', '#', '&', '<', '>']) assert.equal(redactSelector(`[data-token=ab\\${esc}cd][x=1]`), `[data-token=${REDACTED}][x=1]`, esc);
  assert.equal(redactSelector(redactSelector('[data-token=ab\\]cd][x=1]')), `[data-token=${REDACTED}][x=1]`);
  // 找不到配对的 `]`：换到串尾（失败关闭）。
  assert.equal(redactSelector('[token=a[b'), `[token=${REDACTED}`);
  // `=` 两边有空白、CSS 运算符、引号混在值里、值里有空白：都换到配对的 `]`。
  const cases: Array<[string, string]> = [
    ['[data-token = secret][x=1]', `[data-token = ${REDACTED}][x=1]`],
    ['[ data-token=secret ][x=1]', `[ data-token=${REDACTED}][x=1]`],
    ['[data-token^=abc][x=1]', `[data-token^=${REDACTED}][x=1]`],
    ['[data-token *= "abc"][x=1]', `[data-token *= ${REDACTED}][x=1]`],
    ['[data-token|=abc i][x=1]', `[data-token|=${REDACTED}][x=1]`],
    ['[token="ab"cd][x=1]', `[token=${REDACTED}][x=1]`],
    ['[token="a]b"][x=1]', `[token=${REDACTED}][x=1]`],
    ["[token='a]b'][x=1]", `[token=${REDACTED}][x=1]`],
    ['[token=ab cd][x=1]', `[token=${REDACTED}][x=1]`],
  ];
  for (const [sel, want] of cases) {
    assert.equal(redactSelector(sel), want, sel);
    assert.equal(redactSelector(want), want, `idempotent: ${sel}`);
  }
  // 精确匹配的敏感名加运算符（名字不能把运算符吞进去）。
  assert.equal(redactSelector('[pw^=secret][x=1]'), `[pw^=${REDACTED}][x=1]`);
  assert.equal(redactSelector('[sid |= abc][x=1]'), `[sid |= ${REDACTED}][x=1]`);
  // 不紧跟 `[` 的 `名字=`：换到串尾，不在 `]` 处停下（失败关闭）。
  for (const sel of ['[ a]token=abc]def', '#x token=ab]cd', 'a[href="/cb?token=abc]def"]', 'div;token=ab]cd ef', 'text=x&token=ab]cd', 'token=ab]cd']) {
    const out = redactSelector(sel);
    assert.ok(out.endsWith(REDACTED) && !out.includes('cd') && !out.includes('def'), `${sel} -> ${out}`);
    assert.equal(redactSelector(out), out);
  }
  assert.equal(redactSelector('#x token=abc >> div[x=1]'), `#x token=${REDACTED}`);
  // 名字里的 CSS 转义、命名空间前缀、XPath 的 `@`、`-`/`_` 分段里的精确敏感名：先还原名字再判断。
  const named: Array<[string, string]> = [
    ['[t\\oken=secret][x=1]', `[t\\oken=${REDACTED}][x=1]`],
    ['[\\74oken=secret][x=1]', `[\\74oken=${REDACTED}][x=1]`],
    ['[\\74 oken=secret][x=1]', `[\\74 oken=${REDACTED}][x=1]`],
    ['[\\000074oken = secret][x=1]', `[\\000074oken = ${REDACTED}][x=1]`],
    ['[\\000070ass=secret][x=1]', `[\\000070ass=${REDACTED}][x=1]`],
    ['[token| =secret][x=1]', `[token| =${REDACTED}][x=1]`],
    ['[\\apikey =secret][x=1]', `[\\apikey =${REDACTED}][x=1]`],
    ['[a\\[pw = secret][x=1]', `[a\\[pw = ${REDACTED}][x=1]`],
    ['[a\\[pw^=secret][x=1]', `[a\\[pw^=${REDACTED}][x=1]`],
    ['\\[a\\[ pw = secret][x=1]', `\\[a\\[ pw = ${REDACTED}][x=1]`],
    ['[ns|pw=secret][x=1]', `[ns|pw=${REDACTED}][x=1]`],
    ['[*|pw^=secret][x=1]', `[*|pw^=${REDACTED}][x=1]`],
    ['[|sid=secret][x=1]', `[|sid=${REDACTED}][x=1]`],
    ['[data-pw=secret][x=1]', `[data-pw=${REDACTED}][x=1]`],
    ['[data_pass="secret"][x=1]', `[data_pass=${REDACTED}][x=1]`],
    ['xpath=//input[@pw = "secret"]', `xpath=//input[@pw = ${REDACTED}]`],
  ];
  for (const [sel, want] of named) {
    assert.equal(redactSelector(sel), want, sel);
    assert.equal(redactSelector(want), want, `idempotent: ${sel}`);
  }
  // CSS 注释当空白；XPath 的 `!=`、`@前缀:名字`；`.`、`:` 也是分段符。
  const more: Array<[string, string]> = [
    ['[pw/**/=secret][x=1]', `[pw/**/=${REDACTED}][x=1]`],
    ['[/* c */pw /* c */= secret][x=1]', `[/* c */pw /* c */= ${REDACTED}][x=1]`],
    ['xpath=//input[@ns:pw="secret"]', `xpath=//input[@ns:pw=${REDACTED}]`],
    ['xpath=//input[@pw!="secret"]', `xpath=//input[@pw!=${REDACTED}]`],
    ['[data.pw=secret][x=1]', `[data.pw=${REDACTED}][x=1]`],
  ];
  for (const [sel, want] of more) {
    assert.equal(redactSelector(sel), want, sel);
    assert.equal(redactSelector(want), want, `idempotent: ${sel}`);
  }
  // 敏感名后面的注释没闭合：从名字结尾换到串尾（失败关闭）。
  assert.equal(redactSelector('[pw/* =secret][x=1]'), `[pw${REDACTED}`);
  // 认注释不能比不认注释时漏得多：开头注释没闭合、注释里的 `[`、名字中间的注释、前缀里非法的 `%`、值里注释中的 `]`。
  for (const sel of [
    '[/*-pw =secret', '[/*sessionid =secret', '[x=1][/*/data-pw $= "secret" ]',
    '[/* [pw = secret] */ x]', '[pw /* [token = secret] */ = secret]',
    '[x/**/-pw = secret]', '[&/**/data_pass ^= secret]',
    '[%|p%77=secret', '[x%|p%61ss=secret][a=1]', '[%|%61pi_key=secret]', '[a%|%61pi-key=secret]', '[data%2epw=secret]',
    '[pw=/*]*/secret]',
  ]) {
    const out = redactSelector(sel);
    assert.ok(!out.includes('secret'), `${sel} -> ${out}`);
    assert.equal(redactSelector(out), out, `idempotent: ${sel}`);
  }
  assert.equal(redactSelector('xpath=//input[@pw !="secret"]'), `xpath=//input[@pw !=${REDACTED}]`);
  // 无效但可能出现的写法：`]` 紧贴下一个 `名字=`；注释把敏感名从中间切开。
  for (const sel of ['[token]=secret', 'pw]=secret', '[pw]x=secret', 'pass]word=secret', '[a=1]pw]x=secret', 'pw]^=secret', '[a]token]=secret', '[pw=1]sessionid=secret', '[@pw=]sessionid=secret', '[x=1]token=secret', '[t/*x*/oken=secret]', '[t/*x*/oken = secret][a=1]', 't/*x*/oken=secret', '[p/**/w=secret]',
    '[t/*x*/oken /**/=secret]', '[ t/*x*/oken /*y*/=secret]', '[p/* a b */w=secret]', '[/**/ p/**/w =secret]', '[pw]x=a][b="secret"]']) {
    const out = redactSelector(sel);
    assert.ok(!out.includes('secret'), `${sel} -> ${out}`);
    assert.equal(redactSelector(out), out, `idempotent: ${sel}`);
  }
  // 敏感值在 `]` 处结束、但 `]` 后面的字符不可能接在属性选择器后面：值里那个 `]` 是值的一部分，换到串尾。
  // 运算符和 `=` 之间有空白、括号外名字和 `=` 之间有空白，也算。
  const tail: Array<[string, string]> = [
    ['[token=/a]b/]', `[token=${REDACTED}`],
    ['[data-token=a]b][x=1]', `[data-token=${REDACTED}`],
    ['[pw="a"]b"secret"]', `[pw=${REDACTED}`],
    ['[pw ^ =secret][x=1]', `[pw ^ =${REDACTED}][x=1]`],
    ['xpath=//input[@pw ! = "secret"]', `xpath=//input[@pw ! = ${REDACTED}]`],
    ['text=password = secret', `text=password = ${REDACTED}`],
    ['#x pw =secret >> div', `#x pw =${REDACTED}`],
    ['pw] =secret', `pw] =${REDACTED}`],
    ['[pw=a]"secret"]', `[pw=${REDACTED}`],
    ['[pw ^ /**/ =secret]', `[pw ^ /**/ =${REDACTED}]`],
    ['[pw $/*=secret', `[pw $${REDACTED}`],
    ['#x pw /**/ =secret', `#x pw /**/ =${REDACTED}`],
    ['text=password /* c */= secret', `text=password /* c */= ${REDACTED}`],
    ['[pw ^ ^=secret][x=1]', `[pw ^ ^=${REDACTED}][x=1]`],
    ['[pw ~|=secret][x=1]', `[pw ~|=${REDACTED}][x=1]`],
    ['#x t/*x*/oken=a] secret', `#x t/*x*/oken=${REDACTED}`],
    ['#x */pw=secret] secret', `#x */pw=${REDACTED}`],
    ['text=/* a */pw=secret] secret', `text=/* a */pw=${REDACTED}`],
    ['div a*/pw!=a] secret', `div a*/pw!=${REDACTED}`],
    ['text=x /*pw*/= secret', `text=x /*pw*/= ${REDACTED}`],
    ['[a /*x pw*/=secret]', `[a /*x pw*/=${REDACTED}`],
    ['#x a /* token*/=secret; b', `#x a /* token*/=${REDACTED}`],
    ['[/* a */ b */pw=1][y=1]', `[/* a */ b */pw=${REDACTED}`],
    ['[/* q */ x */ pw = 1] secret', `[/* q */ x */ pw = ${REDACTED}`],
    ['[/* c pw=1] secret', `[/* c pw=${REDACTED}`],
    ['a>]token =secret', `a>]token =${REDACTED}`],
    ['a>]token=secret', `a>]token=${REDACTED}`],
  ];
  for (const [sel, want] of tail) {
    assert.equal(redactSelector(sel), want, sel);
    assert.equal(redactSelector(want), want, `idempotent: ${sel}`);
  }
  // `]` 后面是合法的接续字符时，值照旧在 `]` 处结束。
  const keepTail: Array<[string, string]> = [
    ['[data-token=x]:visible', `[data-token=${REDACTED}]:visible`],
    ['//input[@pw="x"]/..', `//input[@pw=${REDACTED}]/..`],
    ['//a[b[@pw=1]]/c', `//a[b[@pw=${REDACTED}]]/c`],
    ['[pw=x] >> text=a', `[pw=${REDACTED}] >> text=a`],
    ['a[pw=x].b#c+d~e,f', `a[pw=${REDACTED}].b#c+d~e,f`],
    [':is([pw=x])', `:is([pw=${REDACTED}])`],
    ...['#', '>', '+', '~', ','].map((c): [string, string] => [`[pw=x]${c}a`, `[pw=${REDACTED}]${c}a`]),
    ['[/* c */ pw /* c */= x][y=1]', `[/* c */ pw /* c */= ${REDACTED}][y=1]`],
    ['[/* a */ /* b */pw /* c */ = x][y=1]', `[/* a */ /* b */pw /* c */ = ${REDACTED}][y=1]`],
    ['[ /* c */pw = x][y=1]', `[ /* c */pw = ${REDACTED}][y=1]`],
    ['[/* a */ /* b */ /* c */pw = x][y=1]', `[/* a */ /* b */ /* c */pw = ${REDACTED}][y=1]`],
    ['//a[@pw="x"]|//b', `//a[@pw=${REDACTED}]|//b`],
  ];
  for (const [sel, want] of keepTail) assert.equal(redactSelector(sel), want, sel);
  for (const sel of ['[type ^ =x]', 'text=Sign in = ok', '[x=1]>a', 'div[a="1"]:has-text("x")','[a=1][b=2]', '[title="a/* b */c"]', '[data-x/**/=1]']) assert.equal(redactSelector(sel), sel);
  // 路径或文字里按分段认出的精确敏感名：换到串尾。
  for (const sel of ['[href="/cb/pw=secret"][x=1]', 'text=data-pw=secret >> div']) {
    const out = redactSelector(sel);
    assert.ok(out.endsWith(REDACTED) && !out.includes('secret'), `${sel} -> ${out}`);
  }
  // 含 `; ` 的选择器（会碰到自由文本的 cookie 行规则）也要幂等。
  for (const sel of ['[token=x]; s=', '[a=1]; [token=x]; b=2', 'text=a=1; token=b']) {
    const once = redactSelector(sel);
    assert.equal(redactSelector(once), once, sel);
    assert.ok(!once.includes('token=x') && !once.includes('token=b'), `${sel} -> ${once}`);
  }
  // 引号里、或紧跟 `=` 的 `名字=`（`text=token=…`、可访问名里的 `token=…`）：换到串尾。
  for (const sel of ['role=textbox[name="token=abc"]', 'text="token=abc"', "text='token=abc'", ':has-text("token=abc")', 'text=token=abc >> div']) {
    const out = redactSelector(sel);
    assert.ok(out.endsWith(REDACTED) && !out.includes('abc'), `${sel} -> ${out}`);
    assert.equal(redactSelector(out), out);
  }
  // 不敏感的照旧（含转义名、引号里的 `名字=`）。
  for (const sel of ['[d\\61ta-x=1][y=2]', '[data-x="a=b"]', 'role=button[name="Author=me"]', '[data-passage=1]', 'text="Sign in"', 'a[href="/cb/path=1"]', '[a/**/=1][b=2]']) {
    assert.equal(redactSelector(sel), sel);
  }
  // 引号没闭合：换到串尾（失败关闭）。
  assert.equal(redactSelector('[token=ab"cd][x=1]'), `[token=${REDACTED}`);
  assert.equal(redactSelector('[data-token = "abc][x=1]'), `[data-token = ${REDACTED}`);
  // 名字不敏感的照旧。
  assert.equal(redactSelector('[type = "password"][x=1]'), '[type = "password"][x=1]');
  assert.equal(redactSelector('role=button[name = "Submit order"]'), 'role=button[name = "Submit order"]');
  // 自由文本不受影响：`]` 不结束值。
  assert.equal(redactText('[data-auth=primary][type=button]'), `[data-auth=${REDACTED}`);
});

test('redactDeep selectorKeys: strings under those keys (also nested, also in arrays) use the selector rule', () => {
  const v = { target: '[data-auth=a][b=c]', mask: ['[data-auth=a][b=c]'], other: '[data-auth=a][b=c]', t: { given: '[data-auth=a][b=c]' },
    given: { note: '[data-auth=a][b=c]' } };
  const out = redactDeep(v, { selectorKeys: ['target', 'mask', 'given'] });
  // 只看字符串所在的键（数组沿用键）：选择器键下面的对象里，别的键照常按自由文本处理。
  assert.deepEqual(out, { target: `[data-auth=${REDACTED}][b=c]`, mask: [`[data-auth=${REDACTED}][b=c]`], other: `[data-auth=${REDACTED}`,
    t: { given: `[data-auth=${REDACTED}][b=c]` }, given: { note: `[data-auth=${REDACTED}` } });
  assert.equal(redactDeep({ target: 'Ab1'.repeat(14) }, { selectorKeys: ['target'] }).target, REDACTED);
});

test('redactSelector stays fast on adversarial input', () => {
  const inputs = ['[token=' + '['.repeat(1e5), '[token=['.repeat(30000), '[token=]'.repeat(30000), '[a=['.repeat(30000),
    '[token=' + '[]'.repeat(50000), '[token=' + ']'.repeat(1e5), '[token=a'.repeat(30000) + ']', '[token=' + '\\'.repeat(1e5), '[token=\\'.repeat(30000),
    '[' + 'a'.repeat(1e5), '[a '.repeat(30000), '[ '.repeat(30000), '[a^'.repeat(30000), '[token = "'.repeat(30000),
    '[token="' + '\\'.repeat(1e5), '[token = ['.repeat(30000), '[token="' + ']'.repeat(1e5), "[a='".repeat(30000),
    '[' + '\\1'.repeat(50000), '[' + '\\111111'.repeat(30000), '[\\'.repeat(30000), '"a='.repeat(30000), "'a=".repeat(30000),
    '[a|'.repeat(30000), '[' + 'a|'.repeat(50000), '[' + '\\1 '.repeat(50000), '[' + '\\'.repeat(1e5),
    '[a /*'.repeat(30000), '[a /* '.repeat(30000) + '*/', '/*'.repeat(50000), '[pw/*'.repeat(30000), '[a/**/'.repeat(30000), 'a=1; '.repeat(30000),
    ']a'.repeat(20000), ']a='.repeat(10000), '[t/*'.repeat(30000), '[a/*'.repeat(30000), 't/*x*/'.repeat(10000) + '=', '[' + 't/*x*/'.repeat(10000) + '=x]',
    '[a ^ '.repeat(30000), 'pw '.repeat(30000), '[pw=x]b'.repeat(30000), 'a ='.repeat(30000),
    'x /*'.repeat(30000), 'x /* x'.repeat(30000), 'x /**/ '.repeat(30000),
    '/**/ '.repeat(30000), '/**/'.repeat(30000), '/* x */ '.repeat(30000), '/* a*/ '.repeat(30000), '\t/*|"*/ '.repeat(30000),
    '*/ /*pw,^x'.repeat(20000), ',*/\t/*^'.repeat(20000), 'x|\t/*/\t;)a*/'.repeat(15000),
    '^ /*[ /**/ *'.repeat(20000), ' ^ /*[ /**/ *'.repeat(20000), ' /**/ */*)[/* "'.repeat(20000), '!/* |[, /**/'.repeat(20000), '[ ^ /*[*/ ^ '.repeat(20000), '[a' + ' /* [ */'.repeat(30000), '[a' + ' /*[*/'.repeat(30000), 'a' + ' /**/'.repeat(30000), 'pw' + ' /*x*/'.repeat(30000), 'x' + '\t/**/\t'.repeat(30000), '[a ^ ^ '.repeat(30000), '[pw ^'.repeat(30000) + '^'.repeat(30000)];
  // 每个输入单独限时：平方级退化在这些长度下要十几秒以上；机器很忙（load 50）时正常输入也可能接近 1 秒，所以每个上限 3 秒、不用总预算。
  for (const s of inputs) {
    const start = performance.now();
    redactSelector(s);
    const ms = performance.now() - start;
    assert.ok(ms < 3000, `${JSON.stringify(s.slice(0, 20))}… took ${ms.toFixed(0)}ms`);
  }
});

// ---- M4 PR0 / T1: name/value pairs, JSON inside strings, new key names, HTML, OAuth code, PEM, XML, multipart ----

const pw = ['hun', 'ter2'].join('');
const secret = ['fake', 'Key', '123'].join('');

test('parseJsonLayers: peels string layers until an object or array, at most maxLayers parses', () => {
  assert.deepEqual(parseJsonLayers('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonLayers(JSON.stringify(JSON.stringify({ a: 1 }))), { a: 1 });
  assert.deepEqual(parseJsonLayers(JSON.stringify(JSON.stringify(JSON.stringify([1])))), [1]);
  assert.equal(parseJsonLayers(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ a: 1 }))))), undefined);      // 四次才到对象
  assert.deepEqual(parseJsonLayers(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ a: 1 })))), 4), { a: 1 });
  for (const s of ['plain', '12', 'null', 'true', '"text"', '', '{"a":']) assert.equal(parseJsonLayers(s), undefined, s);
});

test('redactDeep: a sibling `value` is replaced when name, key, field or header names a sensitive key', () => {
  assert.deepEqual(redactDeep([{ name: 'password', value: pw }]), [{ name: 'password', value: REDACTED }]);
  assert.deepEqual(redactDeep([{ key: 'Authorization', value: secret }]), [{ key: 'Authorization', value: REDACTED }]);
  assert.deepEqual(redactDeep({ field: 'otp_code', value: secret }), { field: 'otp_code', value: REDACTED });
  assert.deepEqual(redactDeep({ headers: [{ name: 'X-Api-Key', value: secret }, { header: 'Cookie', value: 'a=b' }] }),
    { headers: [{ name: 'X-Api-Key', value: REDACTED }, { header: 'Cookie', value: REDACTED }] });
  assert.deepEqual(redactDeep({ variables: { input: { key: 'password', value: { a: [pw] } } } }),
    { variables: { input: { key: 'password', value: REDACTED } } });
  assert.deepEqual(redactDeep({ name: 'password', Value: pw }), { name: 'password', Value: REDACTED });
});

test('redactDeep: ordinary name/value pairs are left alone', () => {
  for (const v of [[{ name: 'city', value: 'Paris' }], { key: 'color', value: 'red' }, { name: 'name', value: 'x' }, { field: 'pinned', value: 'yes' },
    { name: 'pinterest', value: 'u' }, { name: 'password' }, { value: 'v', label: 'password' }, { name: 5, value: 'v' }])
    assert.deepEqual(redactDeep(v), v);
  assert.deepEqual(redactBody('[{"name":"city","value":"Paris"},{"name":"qty","value":"2"}]', 'application/json'),
    '[{"name":"city","value":"Paris"},{"name":"qty","value":"2"}]');
});

test('redactBody: name/value pairs, array and object values under a sensitive key, truncated bodies', () => {
  assert.ok(!redactBody(JSON.stringify([{ name: 'password', value: pw }]), 'application/json')!.includes(pw));
  assert.ok(!redactBody(JSON.stringify({ headers: [{ name: 'X-Api-Key', value: pw }] }), 'application/json')!.includes(pw));
  assert.ok(!redactBody(JSON.stringify({ password: [pw] }), 'application/json')!.includes(pw));
  assert.ok(!redactText(JSON.stringify({ password: [pw] })).includes(pw));
  assert.ok(!redactText(JSON.stringify({ credentials: { user: 'bob', secretNote: pw } })).includes(pw));
  assert.ok(!redactBody('{"password":{"a":"' + pw, 'application/json')!.includes(pw));              // 截断：配不上就换到串尾
  assert.ok(!redactBody('{"blob":"x","password":["a","' + pw, 'application/json')!.includes(pw));
  // 括号配对跳过字符串里的括号和转义引号；配对结束后的内容保留
  const t = redactText('{"password":["a]","b\\"]",{"x":[1]}],"keep":"fine"}');
  assert.equal(t, '{"password":"[REDACTED]","keep":"fine"}');
  assert.equal(redactText(t), t);                                                                    // 幂等
  assert.equal(redactText('{"city":["Paris"],"keep":{"a":1}}'), '{"city":["Paris"],"keep":{"a":1}}');
});

test('redactText: JSON nested in strings, several layers deep', () => {
  const at = ['fake', 'AT', 'x1'].join('');
  const state = JSON.stringify({ 'persist:root': JSON.stringify({ user: JSON.stringify({ accessToken: at, pin: '9876' }) }) });
  const out = redactText(state);
  assert.ok(!out.includes(at) && !out.includes('9876'), out);
  assert.equal(redactText(out), out);
  // 转义形态的数组、对象、数字值
  for (const inner of [{ password: [pw] }, { password: { a: pw } }, { password: 12345678 }, { pin: 4321 }]) {
    const wrapped = JSON.stringify({ a: JSON.stringify({ b: JSON.stringify(inner) }) });
    const o = redactText(wrapped);
    assert.ok(!o.includes(pw) && !o.includes('12345678') && !o.includes('4321'), o);
    assert.equal(redactText(o), o);
  }
  assert.ok(!redactText(JSON.stringify(JSON.stringify({ password: [pw] }))).includes(pw));
  // 反例：不敏感的转义 JSON 不动
  const plain = JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ city: 'Paris', pinned: 1 }) }) });
  assert.equal(redactText(plain), plain);
  // 值里自带的转义引号不算结尾
  const o2 = redactText(JSON.stringify({ a: JSON.stringify({ password: 'x"y' + pw, keep: 'ok' }) }));
  assert.ok(!o2.includes(pw) && o2.includes('keep'), o2);
});

test('redactDeep: a string leaf that is JSON text is judged by its keys', () => {
  const leaf = JSON.stringify({ items: [{ name: 'password', value: pw }], n: 1 });
  assert.ok(!JSON.stringify(redactDeep({ blob: leaf })).includes(pw));
  const ok = JSON.stringify({ items: [{ name: 'city', value: 'Paris' }], n: 1 });
  assert.deepEqual(redactDeep({ blob: ok }), { blob: ok });                                          // 没有敏感内容：原样，不重排
  assert.deepEqual(redactDeep({ blob: '{ "n": 1 }' }), { blob: '{ "n": 1 }' });
});

test('isSensitiveKey: new credential names, split by non-alphanumerics and camel case', () => {
  for (const k of ['passphrase', 'passcode', 'pin', 'otp', 'mfa_code', 'totp', 'private_key', 'privateKey', 'accessKey', 'access_key', 'client_key',
    'PHPSESSID', 'connect.sid', 'laravel_session', 'sessid', 'SAMLResponse', 'otp_code', 'one_time_code', 'userPin', 'user-pin', 'PIN', 'loginOtp', 'OTPCode', 'MFACode', 'PINCode', 'userPINCode', 'accessKEY'])
    assert.ok(isSensitiveKey(k), k);
  for (const k of ['pinned', 'spinner', 'option', 'pinterest', 'name', 'value', 'code', 'state', 'compass', 'bypass', 'passed', 'optional',
    'options', 'opt', 'pingUrl', 'mapping', 'Pinned', 'PINNED', 'Pinterest', 'PINNERS', 'OPTIONS', 'shipping', 'key', 'city'])
    assert.ok(!isSensitiveKey(k), k);
});

test('new key names are replaced as JSON keys, form fields and URL parameters; look-alikes are not', () => {
  const names = ['passphrase', 'passcode', 'pin', 'otp', 'mfa_code', 'totp', 'private_key', 'accessKey', 'PHPSESSID', 'connect.sid', 'SAMLResponse'];
  for (const n of names) {
    assert.deepEqual(redactDeep({ [n]: pw }), { [n]: REDACTED }, n);
    assert.ok(!redactBody(JSON.stringify({ [n]: pw }), 'application/json')!.includes(pw), n);
    assert.ok(!redactBody(`a=1&${n}=${pw}`, 'application/x-www-form-urlencoded')!.includes(pw), n);
    assert.ok(!redactUrl(`https://app.example.com/p?${n}=${pw}&z=1`).includes(pw), n);
    assert.ok(!redactText(`see /p?${n}=${pw}&z=1`).includes(pw), n);
    assert.ok(!redactText(`{"${n}":"${pw}"}`).includes(pw), n);
  }
  for (const n of ['pinned', 'spinner', 'option', 'pinterest', 'name', 'value']) {
    const v = ['plain', 'text'].join('-');
    assert.deepEqual(redactDeep({ [n]: v }), { [n]: v }, n);
    assert.equal(redactBody(`a=1&${n}=${v}`, 'application/x-www-form-urlencoded'), `a=1&${n}=${v}`, n);
    assert.equal(redactUrl(`https://app.example.com/p?${n}=${v}&z=1`), `https://app.example.com/p?${n}=${v}&z=1`, n);
    assert.equal(redactText(`{"${n}":"${v}"}`), `{"${n}":"${v}"}`, n);
  }
  assert.equal(redactUrl('https://www.pinterest.example.com/pin/12?pinned=1&option=a'), 'https://www.pinterest.example.com/pin/12?pinned=1&option=a');
});

test('HTML attributes: value of an input whose name is sensitive, either attribute order', () => {
  assert.ok(!redactText(`<input name="api_key" value="${pw}">`).includes(pw));
  assert.ok(!redactText(`<input value="${pw}" name="password">`).includes(pw));
  assert.ok(!redactText(`<input type='text' NAME='x-api-key' Value='${pw}' />`).includes(pw));
  assert.ok(!redactText(`<input name=pin value=${pw}>`).includes(pw));
  assert.ok(!redactText(`<input name="password" value="a>${pw}">`).includes(pw));                   // 值里带 `>`
  assert.ok(!redactText(`<form><input name="a" value="1"><input value="${pw}" name="otp"></form>`).includes(pw));
  assert.ok(!redactText(`<input name="password" value="${pw}`).includes(pw));                       // 标签没闭合：到串尾
  assert.equal(redactText(`<input name="password" value="${pw}" placeholder="p">`), `<input name="password" value="${REDACTED}" placeholder="p">`);
  for (const h of ['<input name="city" value="Paris">', '<input value="Paris" name="city">', '<input name="pinned" value="x1">', '<input name="pinterest" value="u">',
    '<input name="name" value="x">', '<input name="value" value="v">', '<input name="password" placeholder="Password">', '<input value="v">', 'a < b and c > d name="pin" value="v"'])
    assert.equal(redactText(h), h);
  // 第一个标签的敏感名不影响第二个标签
  assert.equal(redactText('<input name="pin" value="1"><input name="city" value="Paris">'), `<input name="pin" value="${REDACTED}"><input name="city" value="Paris">`);
});

test('OAuth `code` is sensitive only next to a `state` parameter', () => {
  const c = ['fake', 'code', '0123'].join('');
  assert.ok(!redactUrl(`https://app.example.com/cb?code=${c}&state=xyz`).includes(c));
  assert.ok(!redactUrl(`https://app.example.com/cb?state=xyz&code=${c}`).includes(c));
  assert.ok(!redactUrl(`https://app.example.com/cb#code=${c}&state=xyz`).includes(c));
  assert.ok(!redactText(`go to https://app.example.com/cb?code=${c}&state=xyz now`).includes(c));
  assert.ok(!redactText(`/cb?state=xyz&code=${c}`).includes(c));
  assert.ok(!redactBody(`code=${c}&state=xyz`, 'application/x-www-form-urlencoded')!.includes(c));
  assert.equal(redactUrl(`https://app.example.com/cb?code=${c}&state=xyz`), `https://app.example.com/cb?code=${REDACTED}&state=xyz`);
  for (const u of ['https://app.example.com/p?code=abc', 'https://app.example.com/p?code=abc&page=2', 'https://app.example.com/p?statecode=abc&code=1'])
    assert.equal(redactUrl(u), u);
  assert.equal(redactText('see /p?code=abc and /q?state=1'), 'see /p?code=abc and /q?state=1');       // 不在同一个地址里
  assert.equal(redactBody('code=abc&page=2', 'application/x-www-form-urlencoded'), 'code=abc&page=2');
  assert.ok(isSensitiveKey('code') === false);
});

test('OAuth token-exchange bodies: `code_verifier` is a sensitive key, and `code` is sensitive next to `grant_type`', () => {
  const c = ['fake', 'code', '4567'].join('');
  const v = ['fake', 'verifier', '89ab'].join('');
  const form = `grant_type=authorization_code&code=${c}&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb&code_verifier=${v}`;
  const out = redactBody(form, 'application/x-www-form-urlencoded')!;
  assert.ok(!out.includes(c) && !out.includes(v), out);
  assert.ok(out.includes('grant_type=authorization_code') && out.includes('redirect_uri='));
  assert.ok(!redactBody(form, null)!.includes(c));                       // 没有类型，按表单认
  const json = redactBody(JSON.stringify({ grant_type: 'authorization_code', code: c, redirect_uri: 'https://app.example.com/cb', code_verifier: v }), 'application/json')!;
  assert.ok(!json.includes(c) && !json.includes(v), json);
  assert.ok(json.includes('"grant_type":"authorization_code"') && json.includes('redirect_uri'));
  const nested = JSON.stringify({ body: JSON.stringify({ grant_type: 'authorization_code', code: c }) });      // 嵌套序列化的叶子
  assert.ok(!redactDeep({ text: nested }).text.includes(c));
  assert.ok(!redactText(`POST /token?grant_type=authorization_code&code=${c}`).includes(c));
  for (const k of ['code_verifier', 'codeVerifier', 'code-verifier', 'CODE_VERIFIER']) assert.equal(isSensitiveKey(k), true, k);
  // 反例：没有 grant_type 的单独 code 照旧；grant_type 在别的对象里、别的地址里的也不连带
  assert.equal(redactBody(`code=${c}&page=2`, 'application/x-www-form-urlencoded'), `code=${c}&page=2`);
  assert.equal(redactBody(`grant_type=refresh_token&page=2`, 'application/x-www-form-urlencoded'), 'grant_type=refresh_token&page=2');
  assert.equal(redactBody(JSON.stringify({ code: 'E42', page: 2 }), 'application/json'), '{"code":"E42","page":2}');
  assert.equal(redactBody(JSON.stringify({ a: { grant_type: 'x' }, code: 'E42' }), 'application/json'), '{"a":{"grant_type":"x"},"code":"E42"}');
  assert.equal(redactText('see /p?code=abc and /q?grant_type=x'), 'see /p?code=abc and /q?grant_type=x');
  assert.equal(isSensitiveKey('code'), false); assert.equal(isSensitiveKey('grant_type'), false); assert.equal(isSensitiveKey('verifier'), false);
});

test('multipart without a type: a body that starts with blank lines is still recognised; a non-empty preamble is not', () => {
  const real = `\r\n--b\r\nContent-Disposition: form-data; name="password"\r\n\r\n${pw}\r\n--b\r\nContent-Disposition: form-data; name="city"\r\n\r\nParis\r\n--b--`;
  assert.equal(redactBody(real, null), '[multipart: password, city]');
  assert.equal(redactBody(`\n\r\n${real.trimStart()}`, null), '[multipart: password, city]');
  assert.equal(redactBody(real.replaceAll('\r\n', '\n'), 'application/octet-stream'), '[multipart: password, city]');
  // 反例：前言里有内容的不认（Known gaps）；只有空行的普通文本照旧
  const preamble = `hello\r\n${real.trimStart()}`;
  assert.equal(redactBody(preamble, null), redactText(preamble));
  assert.equal(redactBody('\r\n\r\nplain text', null), '\r\n\r\nplain text');
  assert.equal(redactBody('\r\n--b\r\nno disposition header here', null), '\r\n--b\r\nno disposition header here');
});

test('HTML value attribute: type="password" triggers like a sensitive name, in any case and order', () => {
  const pw2 = ['fake', 'pw', '3344'].join('');
  assert.equal(redactText(`<input type="password" id="p" value="${pw2}">`), `<input type="password" id="p" value="${REDACTED}">`);
  assert.equal(redactText(`<input value="${pw2}" TYPE='Password'>`), `<input value="${REDACTED}" TYPE='Password'>`);
  assert.equal(redactText(`<input type=PASSWORD value=${pw2}>`), `<input type=PASSWORD value=${REDACTED}>`);
  assert.equal(redactText(`<input name="city" type="password" value="${pw2}">`), `<input name="city" type="password" value="${REDACTED}">`);
  assert.equal(redactText(`<input type="password" value="${pw2}"><input type="text" value="Paris">`), `<input type="password" value="${REDACTED}"><input type="text" value="Paris">`);
  // 反例：别的类型、别的属性值里带 password 字样、别的标签的 type 都不触发
  for (const h of ['<input type="text" id="p" value="Paris">', '<input type="textpassword" value="Paris">', '<input type="email" value="a">', '<input data-type="password" value="Paris">',
    '<input type="text" name="city" value="password">', '<input type="password" placeholder="Paris">', '<input type="text"><input type="password" value="">'])
    assert.equal(redactText(h), h, h);
});

test('PEM private key blocks are replaced whole; certificates are not', () => {
  const body = ['MIIE', 'fake', 'fake', 'abc+/=='].join('');
  const real = `-----BEGIN PRIVATE KEY-----\n${body}\n${body}\n-----END PRIVATE KEY-----`;
  assert.ok(!redactText(real).includes(body));
  assert.ok(!redactText(`note: ${real} tail`).includes(body));
  assert.equal(redactText(`a ${real} tail`), `a ${REDACTED} tail`);
  assert.ok(!redactBody(JSON.stringify({ blob: real }), 'application/json')!.includes(body));         // 键不敏感的 JSON 值
  assert.ok(!redactBody(JSON.stringify({ blob: real }), 'application/json')!.includes('PRIVATE'));
  assert.ok(!redactText(JSON.stringify({ blob: real })).includes(body));                              // 自由文本里（换行是 `\n` 两个字符）
  for (const label of ['RSA PRIVATE KEY', 'EC PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'])
    assert.ok(!redactText(`-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`).includes(body), label);
  assert.ok(!redactText(`-----BEGIN PRIVATE KEY-----\n${body}`).includes(body));                      // 没有结尾：到串尾
  const cert = `-----BEGIN CERTIFICATE-----\n${body.toLowerCase()}\n-----END CERTIFICATE-----`;
  assert.equal(redactText(cert), cert);
  assert.equal(redactText('-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----'), '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----');
});

test('XML bodies: elements whose name is sensitive lose their text', () => {
  for (const ct of ['application/xml', 'text/xml', 'application/soap+xml', 'application/xml; charset=utf-8', null]) {
    const out = redactBody(`<Login><Password>${pw}</Password></Login>`, ct)!;
    assert.ok(!out.includes(pw), String(ct));
    assert.equal(out, `<Login><Password>${REDACTED}</Password></Login>`);
  }
  const soap = redactBody(`<soap:Envelope><soap:Body><Login><user>bob</user><ns1:ApiKey>${pw}</ns1:ApiKey><token a="1">${pw}</token><x:pin>${pw}</x:pin></Login></soap:Body></soap:Envelope>`, 'text/xml')!;
  assert.ok(!soap.includes(pw) && soap.includes('<user>bob</user>'), soap);
  assert.ok(!redactBody(`<a><Password>${pw}`, 'application/xml')!.includes(pw));                        // 没有结束标签：到串尾
  assert.ok(!redactBody(`<a><credentials><x>${pw}</x></credentials><b>1</b></a>`, 'application/xml')!.includes(pw));
  assert.ok(!redactBody(`<a><![CDATA[x]]><password><![CDATA[${pw}]]></password></a>`, 'application/xml')!.includes(pw));
  const ok = '<order><city>Paris</city><pinned>1</pinned><option>a</option><author>x</author><password/></order>';
  assert.equal(redactBody(ok, 'application/xml'), ok);
  assert.equal(redactBody(`<a><Password>${REDACTED}</Password></a>`, 'text/xml'), `<a><Password>${REDACTED}</Password></a>`);
});

test('multipart bodies without the form-data type keep only the field names', () => {
  const real = `--b\r\nContent-Disposition: form-data; name="password"\r\n\r\n${pw}\r\n--b\r\nContent-Disposition: form-data; name="city"\r\n\r\nParis\r\n--b--`;
  assert.equal(redactBody(real, 'multipart/mixed; boundary=b'), '[multipart: password, city]');
  assert.equal(redactBody(real, 'multipart/related; boundary=b'), '[multipart: password, city]');
  assert.equal(redactBody(real, null), '[multipart: password, city]');
  assert.equal(redactBody(real, 'application/octet-stream'), '[multipart: password, city]');
  assert.equal(redactBody(real, 'multipart/form-data; boundary=b'), '[multipart: password, city]');
  const lf = real.replaceAll('\r\n', '\n');
  assert.ok(!redactBody(lf, null)!.includes(pw));
  // 反例：不像 multipart 的正文照旧
  assert.equal(redactBody('--- a list\n- Content-Disposition is a header', null), '--- a list\n- Content-Disposition is a header');
  assert.equal(redactBody('--b\nplain text without the header', null), '--b\nplain text without the header');
  assert.equal(redactBody('hello\n--b\nContent-Disposition: form-data; name="x"', null), 'hello\n--b\nContent-Disposition: form-data; name="x"');
});

test('the new redaction rules stay fast on adversarial input', () => {
  const inputs = ['{"password":'.repeat(30000), '{"password":['.repeat(30000), '{"password":' + '['.repeat(1e5), '{"password":' + '"'.repeat(1e5),
    '\\"password\\":\\"'.repeat(20000), '\\'.repeat(1e5) + '"password"', ('\\'.repeat(20) + '"a' + '\\'.repeat(20) + '":').repeat(5000),
    '<input name="pin" value="'.repeat(20000), '<a '.repeat(50000), '<a b='.repeat(30000), '<a b="'.repeat(30000), '<'.repeat(1e5), '<input name=pin value='.repeat(20000),
    '<password>'.repeat(30000), '<a><b>'.repeat(30000), '<password>x</password>'.repeat(20000), '<' + 'a'.repeat(1e5),
    '-----BEGIN PRIVATE KEY-----'.repeat(20000), '-----END PRIVATE KEY-----'.repeat(20000), '-----BEGIN '.repeat(30000), '-----BEGIN ' + 'A'.repeat(1e5),
    '?code=a'.repeat(30000), '?code=a&state=b'.repeat(20000), 'code=a&'.repeat(30000), '?state=a&code=a'.repeat(20000),
    '--b\nContent-Disposition: x\n'.repeat(20000), '[{"name":"password","value":'.repeat(20000)];
  for (const s of inputs) {
    for (const f of [redactText, (x: string) => redactBody(x, 'application/xml'), (x: string) => redactBody(x, null), (x: string) => redactUrl(`https://app.example.com/?${x}`)]) {
      const start = performance.now();
      f(s);
      const ms = performance.now() - start;
      assert.ok(ms < 3000, `${JSON.stringify(s.slice(0, 20))}… took ${ms.toFixed(0)}ms`);
    }
  }
});

test('redactDeep on string leaves that look like nested JSON stays fast and never throws', () => {
  const inputs = ['{"a":'.repeat(50000), '['.repeat(1e5), '{"password":' + '['.repeat(1e5), JSON.stringify({ a: 'x'.repeat(1e6) }),
    '{"a":"'.repeat(30000), '"'.repeat(1e5), JSON.stringify(JSON.stringify(JSON.stringify('x'.repeat(1e5))))];
  for (const s of inputs) {
    const start = performance.now();
    redactDeep({ blob: s });
    const ms = performance.now() - start;
    assert.ok(ms < 3000, `${JSON.stringify(s.slice(0, 20))}… took ${ms.toFixed(0)}ms`);
  }
});
