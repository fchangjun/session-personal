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
  const pasteCard = text => {
    const event = new Event('paste',{bubbles:true,cancelable:true});
    Object.defineProperty(event,'clipboardData',{value:{getData:() => text}});
    if ($('cardNumber').dispatchEvent(event)) throw Error('paste not handled');
  };
  const needs = (field, message) => {
    if ($('next').disabled || !$('messageText').textContent.includes(message)) throw Error('no guidance');
    $('next').click();
    if (document.activeElement !== $(field) || $(field).getAttribute('aria-invalid') !== 'true' ||
        $('next').disabled || $('message').className !== 'error') throw Error('focus');
  };
  const ready = async (name, test) => {
    stage = name;
    for (let i=0;i<120;i++) {
      if (test()) return;
      await new Promise(resolve => setTimeout(resolve,60));
    }
    throw Error('timeout');
  };
  const addressMatches = (state,city,zip) => {
    if ($('country').value !== 'US' || $('usFields').hidden || !$('manualLocation').hidden ||
        !$('manualPostalCode').hidden || $('addressSummary') || $('editAddress')) throw Error('address mode');
    for (const [id, menu, expected] of [['region','usRegion',state],['city','usCity',city],['postalCode','usPostalCode',zip]]) {
      if ($(id).value !== expected || $(menu).value !== expected || $(menu).disabled) throw Error('address value');
    }
  };
  const checkSavedNumber = async (name,number) => {
    if ($('savedCard').hidden || $('cardEye').disabled || !$('cardNumber').hidden || $('cardNumber').value ||
        !$('cardName').textContent.includes('••••') || !$('cardName').textContent.endsWith(number.slice(-4)) ||
        $('expiry').value !== '12/35' || !$('expiry').readOnly || $('nameField').hidden) throw Error('saved fields');
    $('cardEye').click();
    await ready(name,() => $('cardEye').getAttribute('aria-pressed') === 'true');
    if ($('cardName').textContent !== number || $('cardNumber').value || $('cvc').value) throw Error('revealed');
    if ($('cardName').getBoundingClientRect().right > $('cardEye').getBoundingClientRect().left ||
        $('cardEye').offsetWidth < 24 || $('cvcEye').offsetWidth < 24) throw Error('eye overlap');
    $('cardEye').click();
    if ($('cardName').textContent === number || !$('cardName').textContent.includes('••••')) throw Error('masked');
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
    await ready('missing Camoufox',() => !$('missing').hidden && !$('installEngine').hidden);
    if ($('engine') || !$('engineStatus').textContent.includes('Camoufox')) throw Error('unexpected engine selector');
    if ($('missing').hidden || !$('next').disabled || $('installEngine').hidden) throw Error();
    checkWidth();
    $('installEngine').click();
    await ready('cancel install',() => $('sheet').open && $('sheetContent').textContent.includes('1.3 GB'));
    $('sheetContent').querySelector('.secondary').click();
    if ($('missing').hidden || !$('next').disabled) throw Error();
    $('installEngine').click();
    $('sheetContent').querySelector('.primary').click();
    await ready('fixture install',() => !$('next').disabled && $('missing').hidden && $('engineStatus').textContent.includes('Camoufox · 指纹保护'));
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
    if (!$('next').disabled || $('getToken').disabled || $('tokenEditor').hidden ||
        $('token').disabled || !$('nextText').textContent.includes('Camoufox')) throw Error();
    input('token','fixture-session');
    if ($('next').disabled) throw Error('plain token');
    $('tokenClear').click();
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
      if ($('token').value || $('accountEmail').textContent !== 'lin@example.test' ||
          $('inlineAction').hidden || !$('inlineAction').textContent.includes('Camoufox')) throw Error();
      $('inlineAction').click();
      $('next').click();
      await ready('plans',() => document.querySelectorAll('.plan').length === 6);
      $('next').click();
      await ready('payment',() => !$('payment').hidden && !$('cvc').disabled);
    };
    await login(true);
    stage = 'empty card picker and US address';
    $('chooseCard').click();
    if (!$('sheetContent').textContent.includes('暂无已存卡片') || $('sheetContent').querySelector('.chosen')) throw Error();
    [...$('sheetContent').querySelectorAll('button')].find(el => el.textContent.includes('读取旧版')).click();
    await ready('load legacy card',() => $('sheetContent').textContent.includes('Legacy Holder'));
    [...$('sheetContent').querySelectorAll('.picker')].find(el => el.textContent.includes('Legacy Holder')).click();
    addressMatches('NH','Nashua','03060');
    if ($('line1').value !== '24 Example Road' || $('rememberCard').checked) throw Error();
    await checkSavedNumber('legacy number','4111 1111 1111 1111');
    $('cardEye').click();
    $('chooseCard').click();
    [...$('sheetContent').querySelectorAll('.picker')].find(el => el.textContent.includes('使用新卡')).click();
    await new Promise(resolve => setTimeout(resolve,100));
    if ($('cardName').textContent || !$('cardEye').disabled || !$('cvcEye').disabled || $('expiry').readOnly ||
        $('cardNumber').type !== 'password' || $('cvc').type !== 'password') throw Error('old card leak');
    if ($('rememberCard').disabled || $('rememberCard').checked || $('cardNumber').value || $('cvc').value ||
        $('addressPreset') || $('rawCard') || $('parseCard')) throw Error();
    needs('cardNumber','卡号');
    input('cardNumber','4242 4242 4242 4242'); input('expiry','12/35');
    input('name','Test Holder'); input('cvc','321');
    stage = 'new card visibility';
    $('cardEye').click();
    if ($('cardNumber').type !== 'text' || $('cvc').type !== 'password') throw Error();
    $('cvcEye').click();
    if ($('cvc').type !== 'text') throw Error();
    window.sessionBlurred();
    if ($('cardNumber').type !== 'password' || $('cvc').type !== 'password' ||
        $('cardNumber').value !== '4242 4242 4242 4242' || $('cvc').value !== '321') throw Error();
    $('cardEye').click(); $('cardEye').click();
    if ($('cardNumber').type !== 'password') throw Error();
    stage = 'reference addresses';
    $('references').click();
    for (const region of ['DE','MT','NH','OR']) {
      select('referenceState',region);
      checkWidth();
      if ($('referenceCity').options.length < 40 || $('sheetContent').querySelectorAll('.picker').length < 2) throw Error();
    }
    select('referenceCity','Portland');
    $('sheetContent').querySelector('.picker').click();
    addressMatches('OR','Portland','97204');
    if ($('name').value !== 'Test Holder' ||
        $('line1').value !== '1221 Southwest 4th Avenue' || $('referenceHint').hidden ||
        $('rememberCard').checked || $('nextText').textContent !== '修改街道地址') throw Error();
    needs('line1','发卡行');
    checkWidth();
    input('line1','10 Example Way');
    if ($('next').disabled || $('city').value !== 'Portland' || !$('referenceHint').hidden ||
        $('line1').hasAttribute('aria-invalid') || $('nextText').textContent !== '前往订阅') throw Error();
    $('references').click();
    select('referenceState','NH'); select('referenceCity','Nashua');
    $('sheetContent').querySelector('.picker').click();
    addressMatches('NH','Nashua','03060');
    input('line1','10 Example Way');
    const alternateZip = [...$('usPostalCode').options].find(o => o.value && o.value !== '03060').value;
    select('usPostalCode',alternateZip);
    addressMatches('NH','Nashua',alternateZip);
    if ($('line1').value !== '10 Example Way') throw Error('street reset');
    select('usRegion','OR');
    if ($('city').value || $('postalCode').value || $('line1').value || !$('usPostalCode').disabled) throw Error();
    stage = 'US city selection';
    $('toggleRegion').click();
    if (!$('usFields').hidden || $('manualLocation').hidden) throw Error();
    input('region','WA'); input('city','Sample City'); input('postalCode','99887');
    $('toggleRegion').click();
    addressMatches('WA','Sample City','99887');
    select('country','CA'); select('country','US');
    if ($('country').value !== 'US' || $('usFields').hidden || $('city').value || $('line1').value) throw Error();
    needs('usRegion','州');
    select('usRegion','OR');
    if ($('usCity').value || !$('usPostalCode').disabled || $('postalCode').value || $('line1').value) throw Error();
    needs('usCity','城市');
    select('usCity','Astoria');
    if ($('usPostalCode').value !== '97103' || $('postalCode').value !== '97103') throw Error();
    needs('line1','街道');
    select('usRegion','NH'); select('usCity','Nashua');
    needs('usPostalCode','邮编');
    select('usPostalCode','03060');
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
    pasteCard('4242 4242 4242 4242 12/2035 123');
    if ($('expiry').value !== '12/35' || $('cvc').value !== '123' || $('cardNumber').value !== '4242 4242 4242 4242') throw Error();
    pasteCard('4242424242424242 12/35 456 4111111111111111');
    if ($('expiry').value !== '12/35' || $('cvc').value !== '123' || !$('messageText').textContent.includes('已保留')) throw Error();
    input('name','Previous Cardholder');
    pasteCard('4111111111111111 10/2034 123 Main Street');
    if ($('expiry').value !== '10/34' || $('cvc').value || $('name').value) throw Error();
    pasteCard('4242424242424242|1235|012');
    if ($('expiry').value !== '12/35' || $('cvc').value !== '012') throw Error();
    pasteCard('卡号：4242424242424242\n有效期：12/35\n安全码：123\n持卡人：测试用户');
    if ($('name').value !== '测试用户' || $('cvc').value !== '123') throw Error();
    pasteCard('4242424242424242');
    if ($('name').value !== '测试用户' || $('expiry').value !== '12/35' || $('cvc').value !== '123') throw Error();
    input('name','Sample User');
    select('country','US'); select('usRegion','NH'); select('usCity','Nashua'); select('usPostalCode','03060');
    input('line1','12 Sample Lane');
    $('rememberCard').click();
    $('next').click();
    await ready('checkout',() => $('nextText').textContent === '返回浏览器');
    if ($('cvc').value || $('cardNumber').value) throw Error();
    $('back').click();
    $('sheetContent').querySelector('.primary').click();
    await ready('reset',() => !$('identity').hidden && !$('token').disabled);
    await login();
    stage = 'reused';
    addressMatches('NH','Nashua','03060');
    await checkSavedNumber('saved number','4242 4242 4242 4242');
    if (innerWidth <= 800) {
      input('cvc','456');
      $('cvcEye').click(); $('cardEye').click();
      await ready('timed reveal',() => $('cardEye').getAttribute('aria-pressed') === 'true');
      await new Promise(resolve => setTimeout(resolve,15300));
      if ($('cardEye').getAttribute('aria-pressed') !== 'false' || $('cvc').type !== 'password' ||
          $('cardName').textContent.includes('4242 4242') || $('cvc').value !== '456') throw Error('timed hide');
      input('cvc','');
    }
    $('cardEye').click();
    await ready('remask on blur',() => $('cardEye').getAttribute('aria-pressed') === 'true');
    window.dispatchEvent(new Event('blur'));
    if ($('cardName').textContent.includes('4242 4242') || $('cardEye').getAttribute('aria-pressed') !== 'false') throw Error();
    needs('cvc','安全码');
    if (!$('cardUsage').textContent.includes('曾预填 · Plus') || $('name').value !== 'Sample User') throw Error();
    $('chooseCard').click();
    if (!$('sheetContent').querySelector('.picker.chosen').textContent.includes('Nashua')) throw Error();
    $('dismiss').click();
    $('references').click();
    select('referenceState','OR'); select('referenceCity','Portland');
    $('sheetContent').querySelector('.picker').click();
    addressMatches('OR','Portland','97204');
    if ($('referenceHint').hidden || $('name').value !== 'Sample User' || $('rememberCard').checked) throw Error();
    input('cvc','999');
    $('history').click();
    await ready('account history',() => $('sheet').open && $('sheetContent').querySelector('.export'));
    if (!$('sheetContent').textContent.includes('Nashua') || $('sheetContent').textContent.includes('42424242')) throw Error();
    $('sheetContent').querySelector('.export').click();
    await ready('JSON export',() => $('sheetContent').textContent.includes('已导出 1 组资料'));
    stage = 'reuse history and retry';
    $('sheetContent').querySelector('.reuse').click();
    addressMatches('NH','Nashua','03060');
    if ($('sheet').open || $('cvc').value || $('line1').value !== '12 Sample Lane' || $('name').value !== 'Sample User' ||
        $('savedCard').hidden || !$('referenceHint').hidden) throw Error();
    input('cvc','111');
    $('next').click();
    await ready('partial prefill',() => $('messageText').textContent.includes('模拟部分预填'));
    if ($('cvc').value || $('nextText').textContent !== '填写安全码') throw Error();
    needs('cvc','安全码');
    $('references').click();
    $('sheetContent').querySelector('.picker').click();
    needs('line1','发卡行');
    input('line1','18 Sample Road');
    needs('cvc','安全码');
    input('cvc','456');
    if ($('next').disabled || $('nextText').textContent !== '重新预填') throw Error();
    $('next').click();
    await ready('retry',() => $('nextText').textContent === '返回浏览器' && !$('next').disabled);
    if ($('cvc').value || !$('references').disabled || !$('cardEye').disabled || !$('cvcEye').disabled) throw Error();
    $('back').click();
    await ready('finish prefilled order',() => $('sheet').open);
    $('sheetContent').querySelector('.primary').click();
    await ready('new manual session',() => !$('identity').hidden && !$('token').disabled);
    await login();
    $('manual').click();
    await ready('confirm manual card',() => $('sheet').open && $('sheetContent').textContent.includes('新卡表单'));
    $('sheetContent').querySelector('.primary').click();
    await ready('manual new card',() => $('messageText').textContent.includes('已打开新银行卡表单') &&
        $('nextText').textContent === '返回浏览器' && !$('next').disabled);
    if ($('cvc').value || $('cardNumber').value || !$('manual').hidden) throw Error();
    checkWidth();
    finish(true);
  } catch { finish(false); }
});
