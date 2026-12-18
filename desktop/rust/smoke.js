// Compiled out of release builds. Only ever exercise the local fixture worker.
document.addEventListener('DOMContentLoaded',async () => {
  let stage = 'boot';
  const $ = id => document.getElementById(id);
  const input = (id, value) => {
    $(id).value = value;
    $(id).dispatchEvent(new Event('input',{bubbles:true}));
  };
  const select = (id, value) => {
    $(id).value = value;
    if ($(id).value !== value) throw Error('missing option');
    $(id).dispatchEvent(new Event('change',{bubbles:true}));
  };
  const ready = async (name, test) => {
    stage = name;
    for (let i=0;i<120;i++) {
      if (test()) return;
      await new Promise(resolve => setTimeout(resolve,60));
    }
    throw Error('timeout');
  };
  const checkWidth = () => {
    for (const item of [$('content'),$('networkModes'),$('payment'),$('sheetContent'),$('sheet')]) {
      if (item.clientWidth && item.scrollWidth > item.clientWidth + 1) throw Error('overflow in ' + item.id);
    }
    if ($('next').getBoundingClientRect().bottom > innerHeight) throw Error('footer');
  };
  const finish = ok => window.ipc.postMessage(JSON.stringify({id:0,op:'smoke',data:{ok,stage}}));
  try {
    await ready('boot',() => window.sessionReceive && $('country').options.length > 1);
    await new Promise(resolve => setTimeout(resolve,200));
    await ready('local network',() => !$('next').disabled && $('localMode').checked && $('nodeFields').hidden);
    checkWidth();
    await window.sessionMenu('settings');
    const label = $('preview').hidden ? ' ' + expectedSessionVersion : ' · 开发预览';
    await ready('version in settings',() => $('sheet').open &&
      $('sheetContent').firstElementChild?.textContent === 'Session · 个人订阅' + label);
    $('dismiss').click();
    await window.sessionMenu('releases');
    await ready('release page',() => !$('toast').hidden && $('toast').textContent.includes('GitHub'));
    $('next').click();
    await ready('local identity',() => !$('identity').hidden && $('connected').textContent === '本机环境');
    if (!$('next').disabled || $('getToken').disabled) throw Error();
    $('changeNode').click();
    await ready('change network',() => !$('network').hidden && !$('proxyMode').disabled);
    if (document.querySelectorAll('#networkModes input').length !== 2) throw Error();
    $('proxyMode').click();
    if ($('nodeFields').hidden || !$('next').disabled || $('networkStatus').textContent !== '待配置') throw Error();
    if (['protocol','relay','dns'].some(key => $(key).value !== 'auto') || !$('advancedFields').hidden) throw Error();
    if ($('getNode').disabled || !$('getNode').textContent.includes('NovProxy 官网')) throw Error();
    $('getNode').click(); // Smoke builds never launch the external site.
    await ready('provider website',() => !$('toast').hidden && $('toast').textContent.includes('NovProxy'));
    if (!$('next').disabled || $('nodeRaw').value) throw Error();
    input('nodeRaw','192.0.2.1:8080:sample:sample-password');
    $('nodePaste').click();
    await ready('parse',() => !$('next').disabled && $('host').value === '192.0.2.1');
    if ($('network').hidden || $('protocol').value !== 'auto' || $('networkStatus').textContent !== '待测试') throw Error();
    checkWidth();
    $('rememberNode').click();
    $('next').click();
    await ready('network',() => !$('identity').hidden);
    if (!$('connected').title.includes('系统中继') || $('relay').value !== 'auto') throw Error();
    stage = 'editor';
    if ($('token').tagName !== 'TEXTAREA' || $('token').clientHeight < 150 || $('getToken').disabled) throw Error();
    $('getToken').click(); // Native smoke feature returns success without opening the browser.
    await ready('manual page',() => !$('toast').hidden && $('toast').textContent.includes('本人账号'));
    input('token','{"accessToken":"test-only"}');
    if (!$('next').disabled || !$('tokenFormat').textContent.includes('accessToken')) throw Error();
    $('tokenClear').click();
    if ($('token').value || !$('next').disabled) throw Error();
    const login = async (expectWait = false) => {
      input('token',JSON.stringify({sessionToken:'fixture-session',accessToken:'ignored',user:{email:'Lin@example.test'}},null,2));
      if (!$('token').value.includes('\n') || !$('tokenFormat').textContent.includes('sessionToken')) throw Error();
      $('next').click();
      if (expectWait) {
        await ready('pending account',() => !$('accountWait').hidden && !$('next').disabled);
        if ($('token').value || !$('tokenEditor').hidden || !$('verified').hidden ||
            $('nextText').textContent !== '重新检查登录' || $('viewAccountWindow').disabled) throw Error();
        $('viewAccountWindow').click();
        $('next').click();
      }
      await ready('account',() => !$('verified').hidden && !$('next').disabled);
      if ($('token').value || $('accountEmail').textContent !== 'lin@example.test') throw Error();
      $('next').click();
      await ready('plans',() => document.querySelectorAll('.plan').length === 6);
      $('next').click();
      await ready('payment',() => !$('payment').hidden && !$('cvc').disabled);
    };
    await login(true);
    stage = 'empty card picker and US address';
    $('chooseCard').click();
    if (!$('sheetContent').textContent.includes('暂无已存卡片') || $('sheetContent').querySelector('.chosen')) throw Error();
    $('dismiss').click();
    if ($('rememberCard').disabled || $('rememberCard').checked || $('cardNumber').value || $('cvc').value ||
        $('addressPreset').options.length !== 2) throw Error();
    input('cardNumber','4242 4242 4242 4242'); input('expiry','12/35');
    input('name','Test Holder'); input('cvc','321');
    stage = 'reference addresses';
    $('references').click();
    for (const region of ['DE','MT','NH','OR']) {
      select('referenceState',region);
      checkWidth();
      if ($('referenceCity').options.length < 40 || $('sheetContent').querySelectorAll('.picker').length < 2) throw Error();
    }
    select('referenceCity','Portland');
    $('sheetContent').querySelector('.picker').click();
    if ($('region').value !== 'OR' || $('name').value !== 'Test Holder' || $('postalCode').value !== '97204' ||
        $('line1').value !== '1221 Southwest 4th Avenue' || !$('next').disabled || !$('usFields').hidden || $('rememberCard').checked) throw Error();
    checkWidth();
    input('line1','10 Example Way');
    if ($('next').disabled || $('city').value !== 'Portland') throw Error();
    $('references').click();
    select('referenceState','NH'); select('referenceCity','Nashua');
    $('sheetContent').querySelector('.picker').click();
    if ($('postalCode').value !== '03060' || $('region').value !== 'NH' || $('city').value !== 'Nashua') throw Error();
    stage = 'US city selection';
    select('addressPreset','us');
    if ($('country').value !== 'US' || $('usFields').hidden || $('city').value || $('line1').value) throw Error();
    select('usRegion','OR');
    if ($('usCity').value || !$('usPostalCode').disabled || $('postalCode').value || $('line1').value) throw Error();
    select('usCity','Astoria');
    if ($('usPostalCode').value !== '97103' || $('postalCode').value !== '97103') throw Error();
    if (!$('next').disabled) throw Error();
    select('usRegion','NH'); select('usCity','Nashua'); select('usPostalCode','03060');
    input('line1','16 Example Road');
    if ($('postalCode').value !== '03060' || $('name').value !== 'Test Holder' || $('line2').value) throw Error();
    if ($('next').disabled || $('nextText').textContent !== '前往订阅') throw Error();
    $('next').click();
    if ($('sheet').open) throw Error();
    await ready('manual address checkout',() => $('nextText').textContent === '返回浏览器');
    if ($('cvc').value || $('cardNumber').value || !$('messageText').textContent.includes('资料已预填')) throw Error();
    $('back').click();
    $('sheetContent').querySelector('.primary').click();
    await ready('manual address reset',() => !$('identity').hidden && !$('token').disabled);
    await login();
    $('chooseCard').click();
    [...$('sheetContent').querySelectorAll('.picker')].find(el => el.textContent.includes('使用新卡')).click();
    if ($('cvc').disabled || $('cvc').value || $('name').value || $('line1').value || $('rememberCard').disabled) throw Error();
    stage = 'new card';
    input('rawCard','4242 4242 4242 4242 12/2035 123');
    $('parseCard').click();
    if ($('expiry').value !== '12/35' || $('cvc').value !== '123' || $('rawCard').value) throw Error();
    input('name','Sample User'); input('city','Sample City'); input('line1','12 Sample Lane');
    $('rememberCard').click();
    $('next').click();
    await ready('checkout',() => $('nextText').textContent === '返回浏览器');
    if ($('cvc').value || $('cardNumber').value) throw Error();
    $('back').click();
    $('sheetContent').querySelector('.primary').click();
    await ready('reset',() => !$('identity').hidden && !$('token').disabled);
    await login();
    stage = 'reused';
    if ($('savedCard').hidden || $('cvc').value || !$('next').disabled || !$('addressSummary').textContent.includes('Sample City')) throw Error();
    if (!$('cardUsage').textContent.includes('曾预填 · Plus') || $('name').value !== 'Sample User') throw Error();
    $('chooseCard').click();
    if (!$('sheetContent').querySelector('.picker.chosen').textContent.includes('Sample City')) throw Error();
    $('dismiss').click();
    $('history').click();
    await ready('account history',() => $('sheet').open && $('sheetContent').querySelector('.export'));
    if (!$('sheetContent').textContent.includes('Sample City') || $('sheetContent').textContent.includes('42424242')) throw Error();
    $('sheetContent').querySelector('.export').click();
    await ready('JSON export',() => $('sheetContent').textContent.includes('已导出 1 组资料'));
    $('dismiss').click();
    input('cvc','456');
    if ($('next').disabled) throw Error();
    finish(true);
  } catch { finish(false); }
});
