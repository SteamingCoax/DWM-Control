// Sign-in page for remote access.
(function () {
  'use strict';

  var form = document.getElementById('login-form');
  var input = document.getElementById('login-password');
  var button = document.getElementById('login-submit');
  var message = document.getElementById('login-message');
  var insecure = document.getElementById('login-insecure');

  if (insecure && window.location.protocol !== 'https:') insecure.hidden = false;

  // A long password typed blind on a phone, with a lock-out after a few wrong tries.
  var show = document.getElementById('login-show');
  if (show) {
    show.addEventListener('change', function () {
      input.type = show.checked ? 'text' : 'password';
    });
  }

  function setBusy(busy) {
    button.disabled = busy;
    button.textContent = busy ? 'Signing in…' : 'Sign in';
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var password = input.value;
    if (!password) {
      message.textContent = 'Enter the password.';
      input.focus();
      return;
    }

    message.textContent = '';
    setBusy(true);

    fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Remote-Request': '1' },
      body: JSON.stringify({ password: password }),
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        if (response.ok && body && body.ok) {
          window.location.replace('/');
          return;
        }
        message.textContent = (body && body.error) || 'Could not sign in.';
        input.value = '';
        input.focus();
        setBusy(false);
      });
    }).catch(function () {
      message.textContent = 'Could not reach the host. Check the connection and try again.';
      setBusy(false);
    });
  });
})();
