/**
 * Synthetic pages for the visual checks: each seeded defect next to a clean
 * version that looks similar. The expected answers are in the spec, not here.
 */
const page = (css: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Synthetic shop</title><style>
*{box-sizing:border-box}body{margin:0;font:16px/1.5 sans-serif;color:#222;background:#fff}main{padding:16px}h1{font-size:24px;margin:0 0 12px}button{font:inherit;padding:8px 12px;border:1px solid #446;background:#dde;border-radius:4px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}
${css}</style></head><body>${body}</body></html>`;

const LOREM = 'Our synthetic lamps are made for reading. Each one has a warm light, a long cable and a switch that is easy to find in the dark. ';
const IMG = (w: number, h: number) => `data:image/png;base64,PNG${w}x${h}`;
const tall = `<p style="height:1400px">Long list of synthetic goods.</p>`;

export interface PagePair { id: string; broken: string; clean: string }

export const PAIRS: PagePair[] = [
  {
    id: 'wide-table',
    broken: page('table{width:900px}', `<main><h1>Prices</h1><table id="prices"><tr><td>Lamp</td><td>10</td><td>In stock</td></tr></table></main>`),
    clean: page('table{width:900px}.scroll{overflow-x:auto}', `<main><h1>Prices</h1><div class="scroll" tabindex="0"><table id="prices"><tr><td>Lamp</td><td>10</td><td>In stock</td></tr></table></div></main>`),
  },
  {
    id: 'cut-text',
    broken: page('#card{height:60px;overflow:hidden;width:260px}', `<main><h1>Lamp</h1><div id="card"><p id="about" style="margin:0">${LOREM}</p></div></main>`),
    clean: page('#card{min-height:60px;overflow:hidden;width:260px}', `<main><h1>Lamp</h1><div id="card"><p id="about" style="margin:0">${LOREM}</p></div></main>`),
  },
  {
    id: 'cut-button',
    broken: page('#bar{width:200px;overflow:hidden;white-space:nowrap}', `<main><h1>Cart</h1><div id="bar"><button id="back">Go back</button> <button id="pay">Continue to payment</button></div></main>`),
    clean: page('#bar{overflow:hidden}', `<main><h1>Cart</h1><div id="bar"><button id="back">Go back</button> <button id="pay">Continue to payment</button></div></main>`),
  },
  {
    id: 'ellipsis',
    broken: page('#name{width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}', `<main><h1>Orders</h1><p id="name">Reading lamp with a very long name</p></main>`),
    clean: page('#name{width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}', `<main><h1>Orders</h1><p id="name" title="Reading lamp with a very long name">Reading lamp with a very long name</p></main>`),
  },
  {
    id: 'covered-button',
    broken: page('.box{position:relative;height:80px}#promo{position:absolute;inset:0;background:rgba(255,220,0,.25)}', `<main><h1>Offer</h1><div class="box"><button id="buy">Buy now</button><div id="promo"></div></div></main>`),
    clean: page('.box{position:relative;height:80px}#promo{position:absolute;inset:0;background:rgba(255,220,0,.25);pointer-events:none}', `<main><h1>Offer</h1><div class="box"><button id="buy">Buy now</button><div id="promo" aria-hidden="true"></div></div></main>`),
  },
  {
    // Only the right part is covered: a test of the centre point alone would miss it.
    id: 'half-covered-button',
    broken: page('.box{position:relative;height:60px}#buy{position:absolute;left:0;width:200px;height:40px}#tag{position:absolute;left:104px;width:120px;height:40px;background:#fc0}', `<main><h1>Offer</h1><div class="box"><button id="buy">Buy now</button><div id="tag"></div></div></main>`),
    clean: page('.box{position:relative;height:60px}#buy{position:absolute;left:0;width:200px;height:40px}#tag{position:absolute;left:204px;width:80px;height:40px;background:#fc0}', `<main><h1>Offer</h1><div class="box"><button id="buy">Buy now</button><div id="tag"></div></div></main>`),
  },
  {
    id: 'chat-bubble',
    broken: page('#chat{position:fixed;right:8px;bottom:8px;width:200px;height:70px;background:#036;color:#fff}#send{float:right;width:180px}', `<main><h1>Contact</h1>${tall}<button id="send">Send message</button></main><div id="chat">Chat</div>`),
    clean: page('#chat{position:fixed;right:8px;bottom:8px;width:200px;height:70px;background:#036;color:#fff}#send{float:right;width:180px}main{padding-bottom:140px}', `<main><h1>Contact</h1>${tall}<button id="send">Send message</button></main><div id="chat">Chat</div>`),
  },
  {
    id: 'overlapping-text',
    broken: page('#sub{margin:-30px 0 0}', `<main><h1 id="title">Reading lamp</h1><p id="sub">Now with a longer cable</p></main>`),
    clean: page('.card{position:relative;width:220px;height:80px;border:1px solid #999}#badge{position:absolute;top:0;left:0;background:#c00;color:#fff;padding:2px 60px 2px 6px}', `<main><h1 id="title">Reading lamp</h1><div class="card"><span id="sub">New price</span><span id="badge">Sale</span></div></main>`),
  },
  {
    id: 'fixed-header',
    broken: page('#top{position:fixed;top:0;left:0;right:0;height:64px;background:#036;color:#fff}', `<header id="top">Shop</header><main><h1 id="title">Reading lamp</h1>${tall}</main>`),
    clean: page('#top{position:fixed;top:0;left:0;right:0;height:64px;background:#036;color:#fff}main{padding-top:80px}', `<header id="top">Shop</header><main><h1 id="title">Reading lamp</h1>${tall}</main>`),
  },
  {
    id: 'anchor-under-header',
    broken: page('#top{position:sticky;top:0;height:64px;background:#036;color:#fff}', `<header id="top">Shop</header><main><h1>Help</h1><a id="jump" href="#returns">Returns</a>${tall}<h2 id="returns">Returns</h2>${tall}</main>`),
    clean: page('#top{position:sticky;top:0;height:64px;background:#036;color:#fff}h2{scroll-margin-top:80px}', `<header id="top">Shop</header><main><h1>Help</h1><a id="jump" href="#returns">Returns</a>${tall}<h2 id="returns">Returns</h2>${tall}</main>`),
  },
  {
    id: 'cut-dialog',
    broken: page('#ask{position:fixed;top:40px;left:10px;right:10px;height:900px;background:#fff;border:1px solid #000}#yes{position:absolute;bottom:10px}', `<main><h1>Account</h1></main><div id="ask" role="dialog" aria-modal="true" aria-label="Delete account"><p>Really?</p><button id="yes">Yes</button></div>`),
    clean: page('#ask{position:fixed;top:40px;left:10px;right:10px;max-height:300px;overflow:auto;background:#fff;border:1px solid #000}', `<main><h1>Account</h1><button>Open</button></main><div id="ask" role="dialog" aria-modal="true" aria-label="Delete account"><p style="height:700px">Really?</p><button id="yes">Yes</button></div>`),
  },
  {
    id: 'late-banner',
    broken: page('#news{height:220px;background:#cde}', `<div id="slot"></div><main id="body"><h1>News</h1><p>${LOREM.repeat(4)}</p></main><script>setTimeout(()=>{const d=document.createElement('div');d.id='news';d.textContent='Sale';document.getElementById('slot').append(d)},250)</script>`),
    clean: page('#slot{height:220px}#news{height:220px;background:#cde}', `<div id="slot"></div><main id="body"><h1>News</h1><p>${LOREM.repeat(4)}</p></main><script>setTimeout(()=>{const d=document.createElement('div');d.id='news';d.textContent='Sale';document.getElementById('slot').append(d)},250)</script>`),
  },
  {
    id: 'missing-picture',
    broken: page('', `<main><h1>Lamp</h1><img id="photo" alt="Lamp on a desk" width="200" height="100" src="data:image/png;base64,AAAA"></main>`),
    clean: page('', `<main><h1>Lamp</h1><img id="photo" alt="Lamp on a desk" width="200" height="100" src="${IMG(200, 100)}"></main>`),
  },
  {
    id: 'stretched-picture',
    broken: page('', `<main><h1>Lamp</h1><img id="photo" alt="Size chart" style="width:280px;height:60px" src="${IMG(200, 100)}"></main>`),
    clean: page('', `<main><h1>Lamp</h1><img id="photo" alt="Size chart" style="width:280px;height:60px;object-fit:cover" src="${IMG(200, 100)}"></main>`),
  },
  {
    id: 'text-outside-button',
    broken: page('#go{width:90px;white-space:nowrap}', `<main><h1>Cart</h1><button id="go">Continue to checkout</button></main>`),
    clean: page('#go{min-width:90px}', `<main><h1>Cart</h1><button id="go">Continue to checkout</button></main>`),
  },
];

/** Harmless layouts that simple checks report by mistake. */
export const LOOKALIKES: { id: string; html: string }[] = [
  { id: 'closed-menu', html: page('#menu{position:fixed;top:0;left:0;width:260px;height:100%;transform:translateX(-100%);background:#eee}body{overflow-x:hidden}#side{position:absolute;right:-280px;top:0;width:260px}', `<nav id="menu"><a href="/a">Lamps</a></nav><aside id="side"><a href="/b">Filters</a></aside><main><h1>Shop</h1></main>`) },
  { id: 'hidden-label', html: page('', `<main><h1>Shop</h1><button><span class="sr">Open the search field</span><span aria-hidden="true">S</span></button></main>`) },
  { id: 'accordion', html: page('#panel{height:0;overflow:hidden}', `<main><h1>Questions</h1><button aria-expanded="false" aria-controls="panel">Delivery</button><div id="panel"><p>${LOREM}</p></div></main>`) },
  { id: 'scroll-row', html: page('#row{display:flex;overflow-x:auto;gap:8px}#row button{flex:0 0 160px}', `<main><h1>Sizes</h1><div id="row">${[1, 2, 3, 4].map((n) => `<button>Size ${n}</button>`).join('')}</div></main>`) },
  { id: 'open-dropdown', html: page('.wrap{position:relative}#list{position:absolute;top:40px;left:0;margin:0;padding:8px;background:#fff;border:1px solid #333;list-style:none;width:200px}', `<main><h1>Sort</h1><div class="wrap"><button aria-expanded="true">Sort by</button><ul id="list" role="listbox"><li role="option" tabindex="-1">Price</li><li role="option" tabindex="-1">Name</li></ul></div><p>Twelve lamps</p><button id="under">Compare</button></main>`) },
  { id: 'styled-checkbox', html: page('label{position:relative;padding-left:28px;display:block}label input{position:absolute;left:0;top:2px;width:20px;height:20px}label i{position:absolute;left:0;top:2px;width:20px;height:20px;border:1px solid #333;background:#fff}', `<main><h1>Options</h1><label><input type="checkbox" id="gift"><i></i>Gift wrap</label></main>`) },
  { id: 'search-icon', html: page('.f{position:relative;width:240px}.f input{width:100%;height:40px}.f button{position:absolute;right:2px;top:2px;height:36px;width:36px;padding:0}', `<main><h1>Search</h1><div class="f"><input aria-label="Search"><button aria-label="Go">›</button></div></main>`) },
  { id: 'round-button', html: page('#r{border-radius:50%;width:60px;height:60px;padding:0}', `<main><h1>Player</h1><button id="r">Play</button></main>`) },
  { id: 'wrapped-link', html: page('main{width:240px}', `<main><h1>Terms</h1><p>Before you order <a id="t" href="/terms">please read all of the terms and conditions</a> carefully.</p></main>`) },
  { id: 'tight-heading', html: page('h1{line-height:.95;margin:0}p.k{margin:0;line-height:.95}', `<main><p class="k">New in</p><h1>Reading lamps and desk lights for the winter</h1></main>`) },
  { id: 'read-more', html: page('#more{height:48px;overflow:hidden}', `<main><h1>About</h1><div id="more">${LOREM}</div><button aria-expanded="false" aria-controls="more">Read more</button></main>`) },
];

/** A second set, written after the rules and used to check that they were not fitted to the first one. */
export const HELD_OUT: PagePair[] = [
  {
    id: 'long-word',
    broken: page('', `<main><h1 id="code">Order-SYNTHETICORDERNUMBERWITHOUTANYBREAKATALL0001</h1></main>`),
    clean: page('h1{overflow-wrap:anywhere}', `<main><h1 id="code">Order-SYNTHETICORDERNUMBERWITHOUTANYBREAKATALL0001</h1></main>`),
  },
  {
    id: 'cut-in-grid',
    broken: page('.g{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.c{min-width:0;overflow:hidden;border:1px solid #999}', `<main><h1>Plans</h1><div class="g"><div class="c"><b id="plan">Professional</b></div><div class="c">Free</div><div class="c">Team</div></div></main>`).replace('.c{', '.c{font-size:28px;'),
    clean: page('.g{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.c{min-width:0;overflow:hidden;border:1px solid #999}', `<main><h1>Plans</h1><div class="g"><div class="c"><b id="plan">Professional</b></div><div class="c">Free</div><div class="c">Team</div></div></main>`),
  },
  {
    id: 'fixed-footer',
    broken: page('#foot{position:fixed;left:0;right:0;bottom:0;height:90px;background:#222;color:#fff}', `<main><h1>Terms</h1>${tall}<p id="last">The last rule.</p></main><footer id="foot">Pay</footer>`),
    clean: page('#foot{position:sticky;bottom:0;height:90px;background:#222;color:#fff}', `<main><h1>Terms</h1>${tall}<p id="last">The last rule.</p></main><footer id="foot">Pay</footer>`),
  },
  {
    id: 'covered-field',
    broken: page('form{position:relative}#hint{position:absolute;top:20px;left:0;width:300px;height:60px;background:#ffd}', `<main><h1>Join</h1><form><label>Name<br><input id="who"></label><div id="hint">Use your full name</div></form></main>`),
    clean: page('form{position:relative}#hint{margin-top:8px;width:300px;height:60px;background:#ffd}', `<main><h1>Join</h1><form><label>Name<br><input id="who"></label><div id="hint">Use your full name</div></form></main>`),
  },
  {
    id: 'columns-collide',
    broken: page('.r{display:flex}.r div{width:100px;flex:none;white-space:nowrap}', `<main><h1>Orders</h1><div class="r"><div id="a">Reading lamp, extra tall</div><div id="b">Sent on Monday</div></div></main>`),
    clean: page('.r{display:flex;gap:8px}.r div{flex:1}', `<main><h1>Orders</h1><div class="r"><div id="a">Reading lamp, extra tall</div><div id="b">Sent on Monday</div></div></main>`),
  },
  {
    id: 'wide-dialog',
    broken: page('#d{position:fixed;top:50px;left:50%;width:600px;transform:translateX(-50%);background:#fff;border:1px solid}', `<main><h1>Shop</h1></main><div id="d" role="dialog" aria-label="Cookies"><button>Accept</button></div>`),
    clean: page('#d{position:fixed;top:50px;left:50%;width:300px;transform:translateX(-50%);background:#fff;border:1px solid}', `<main><h1>Shop</h1></main><div id="d" role="dialog" aria-label="Cookies"><button>Accept</button></div>`),
  },
  {
    id: 'tiny-picture',
    broken: page('', `<main><h1>Map</h1><img id="map" alt="Way to the shop" src="${IMG(60, 40)}" style="width:300px;height:200px"></main>`),
    clean: page('', `<main><h1>Map</h1><img id="map" alt="Way to the shop" src="${IMG(300, 200)}" style="width:300px;height:200px"></main>`),
  },
  {
    id: 'clamped-text',
    broken: page('#c{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}', `<main><h1>Lamp</h1><p id="c">${LOREM.repeat(2)}</p></main>`),
    clean: page('', `<main><h1>Lamp</h1><p id="c">${LOREM.repeat(2)}</p></main>`),
  },
];

export const HELD_OUT_LOOKALIKES: { id: string; html: string }[] = [
  { id: 'toast', html: page('#toast{position:fixed;left:16px;bottom:16px;background:#222;color:#fff;padding:12px;pointer-events:none}', `<main><h1>Cart</h1>${tall}<p>End</p><p style="height:90px"></p></main><div id="toast" role="status">Saved</div>`) },
  { id: 'card-link', html: page('.card{position:relative;border:1px solid #999;padding:12px}.card a::after{content:"";position:absolute;inset:0}.card button{position:relative;z-index:1}', `<main><h1>Lamps</h1><div class="card"><a href="/lamp">Reading lamp</a><p>Warm light</p><button>Add</button></div></main>`) },
  { id: 'image-text', html: page('.h{position:relative;height:200px;background:#345}.h img{width:100%;height:200px;object-fit:cover}.h p{position:absolute;left:12px;bottom:8px;color:#fff}', `<main><h1>Shop</h1><div class="h"><img alt="Desk" src="${IMG(400, 200)}"><p>New lamps</p></div></main>`) },
  { id: 'inner-scroll', html: page('body{height:100vh;overflow:hidden;display:flex;flex-direction:column}#log{flex:1;overflow:auto}', `<header>Messages</header><div id="log" tabindex="0">${tall}<button>Older</button></div><footer><button>Send</button></footer>`) },
  { id: 'number-badge', html: page('#n{position:relative;margin:12px}#n span{position:absolute;top:-8px;right:-8px;background:#c00;color:#fff;border-radius:10px;padding:0 6px;font-size:12px}', `<main><h1>Shop</h1><button id="n">Cart<span>3</span></button></main>`) },
  { id: 'select-and-range', html: page('', `<main><h1>Filter</h1><p><label>Size <select><option>Small and very long option text</option></select></label></p><p><label>Price <input type="range"></label></p><p><input type="checkbox" aria-label="In stock"> <input type="date" aria-label="From"></p></main>`) },
  { id: 'right-to-left', html: page('html{direction:rtl}', `<main><h1>متجر</h1><p>${LOREM}</p><button>Buy</button></main>`) },
];

/** The product page of the baseline tests. `v` selects one seeded change. */
export function product(v: 'approved' | 'same' | 'noise' | 'clipping' | 'covered' | 'removed' | 'redesign', clock: string): string {
  const extra: Record<string, string> = {
    clipping: '#buy{width:70px;overflow:hidden;white-space:nowrap}',
    covered: '#row{position:relative}#row::after{content:"";position:absolute;inset:0;background:rgba(250,250,210,.6)}',
    removed: '#wish{display:none}',
    redesign: '#buy{background:#063;color:#fff}',
  };
  const dots = v === 'noise' ? [[40, 300], [111, 341], [200, 377], [260, 420], [310, 455]].map(([x, y]) => `<i aria-hidden="true" style="position:absolute;left:${x}px;top:${y}px;width:1px;height:1px;background:#555"></i>`).join('') : '';
  return page(`#row{height:60px}label{display:block;margin:12px 0}${extra[v] ?? ''}`, `<main><h1>Reading lamp</h1><p id="seen">Updated at ${clock}</p><div id="row"><button id="buy">Buy this lamp</button> <button id="wish">Remember</button></div>
<label>Password <input id="pw" type="password" value="synthetic-secret"></label><label>Card <input id="card" autocomplete="cc-number" value="0000 0000 0000 0000"></label><p id="customer">Fictional Customer</p>${dots}</main>`);
}
