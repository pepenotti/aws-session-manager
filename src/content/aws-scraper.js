/**
 * aws-scraper.js — Content script injected into AWS Console pages.
 *
 * Responsibilities:
 *  1. Extract the currently logged-in account from the page DOM.
 *  2. Expose the result as window.__awsSessionInfo for the service worker.
 *  3. Watch for pending auto-fill credentials and fill the sign-in form.
 *  4. Observe DOM mutations so the account info is kept up-to-date in SPAs.
 */

(function () {
  'use strict';

  // ─── Account info extraction ───────────────────────────────────────────────

  const ACCOUNT_MENU_SELECTORS = [
    '[data-testid="account-detail-menu"]',
    '#nav-accountMenu',
    '[data-testid="more-menu__awsc-nav-account-menu-button"]',
    'span[data-testid="aws-my-account-details"]',
    '.awsc-nav-account-menu-parent',
  ];

  /**
   * Attempt to extract account info from the AWS Console navigation header.
   * Returns null if the page is not the console or the user is not logged in.
   *
   * @returns {{ accountId: string, alias: string, userName: string }|null}
   */
  function extractAccountInfo() {
    for (const selector of ACCOUNT_MENU_SELECTORS) {
      const el = document.querySelector(selector);
      if (!el) continue;

      const text = el.textContent ?? '';

      // Typical format: "alice @ 123456789012" or "my-alias @ 123456789012"
      const atMatch = text.match(/(.+?)\s*@\s*(\d{12})/);
      if (atMatch) {
        const rawLeft = atMatch[1].trim();
        const accountId = atMatch[2].trim();
        // The left side may be "username" or "alias / username"
        const slashParts = rawLeft.split('/').map(s => s.trim());
        const alias    = slashParts.length > 1 ? slashParts[0] : accountId;
        const userName = slashParts[slashParts.length - 1];
        return { accountId, alias, userName };
      }

      // Fallback: just a 12-digit number somewhere in the element
      const idMatch = text.match(/(\d{12})/);
      if (idMatch) {
        return { accountId: idMatch[1], alias: idMatch[1], userName: '' };
      }
    }
    return null;
  }

  function publishAccountInfo() {
    let info = extractAccountInfo();

    // Fallback: extract accountId directly from the multi-session URL.
    // AWS format: {accountId}-{random}.{region}.console.aws.amazon.com
    if (!info) {
      const m = window.location.hostname.match(
        /^(\d{12})-[a-z0-9]+\.[a-z0-9-]+\.console\.aws\.amazon\.com$/
      );
      if (m) {
        info = { accountId: m[1], alias: m[1], userName: '' };
      }
    }

    window.__awsSessionInfo = info;
    if (info) {
      chrome.runtime.sendMessage({ type: 'CONTENT_SESSION_UPDATE', info }).catch(() => {});
    }
  }

  // Run once on load, then observe DOM changes (AWS Console is a React SPA).
  publishAccountInfo();

  let observerTimer = null;
  const observer = new MutationObserver(() => {
    clearTimeout(observerTimer);
    observerTimer = setTimeout(publishAccountInfo, 500);
  });
  observer.observe(document.body, { childList: true, subtree: true });

  // ─── Auto-fill sign-in form ────────────────────────────────────────────────

  /**
   * Detect if the current page is an AWS sign-in form and auto-fill it
   * if pending credentials are waiting in chrome.storage.session.
   */
  async function maybeAutoFill() {
    // Only attempt on the signin domain.
    if (!window.location.hostname.includes('signin.aws.amazon.com')) {
      return;
    }

    // Extract account ID from the subdomain, e.g. "123456789012.signin.aws.amazon.com"
    const subdomainMatch = window.location.hostname.match(/^(\d{12}|[\w-]+)\.signin/);
    const accountKey = subdomainMatch?.[1] ?? null;

    // Content scripts cannot access chrome.storage.session directly.
    // Ask the service worker for the pending autofill entry via message passing.
    // Retry for up to 5s to handle service-worker write latency.
    const credLookupStart = Date.now();
    let creds = null;

    while (!creds && Date.now() - credLookupStart < 5_000) {
      let resp;
      try {
        resp = await chrome.runtime.sendMessage({ type: 'GET_PENDING_AUTOFILL', accountKey });
      } catch (err) {
        console.warn('[AWS-SM] sendMessage failed:', err.message);
        break;
      }
      if (resp?.ok && resp.creds) {
        creds = resp.creds;
      } else {
        await new Promise(r => setTimeout(r, 300));
      }
    }

    if (!creds) {
      console.warn('[AWS-SM] no matching credentials found after 5s');
      return;
    }
    // ── Handle already-logged-in bypass ───────────────────────────────────────
    // If AWS redirected us to the console instead of showing the sign-in form,
    // it means a session for this account (or another account) is already active.
    // Nothing to fill — just log and bail. Credentials were already consumed
    // by the service worker's GET_PENDING_AUTOFILL handler.
    if (!window.location.hostname.includes('signin.aws.amazon.com')) {
      console.warn('[AWS-SM] redirected to console — already logged in, no form to fill');
      chrome.runtime.sendMessage({ type: 'CONTENT_SESSION_UPDATE', info: extractAccountInfo() }).catch(() => {});
      return;
    }

    // Wait for form elements to be present.
    const maxWaitMs = 10_000;
    const startTime = Date.now();

    /**
     * Try to find and click a dismiss button inside a visible dialog.
     * Returns true if a button was clicked.
     */
    function dismissVisibleModal() {
      // ── AWS feedback survey modal ─────────────────────────────────────────
      // The modal is always in the DOM (hidden via CSS class on page load).
      // MUST check offsetParent to confirm it is currently visible.
      const surveyCancel = document.querySelector('[data-testid="form-widget-modal-cancel-button"]');
      if (surveyCancel && surveyCancel.offsetParent !== null) {
        surveyCancel.click();
        return true;
      }
      // Fallback: the X close button in the survey header.
      const surveyClose = document.querySelector('button[aria-label="Close feedback dialog"]');
      if (surveyClose && surveyClose.offsetParent !== null) {
        surveyClose.click();
        return true;
      }

      // ── Generic role="dialog" modal ───────────────────────────────────────
      // querySelectorAll so we skip hidden dialogs and find the first visible one.
      const visibleModal = Array.from(document.querySelectorAll('[role="dialog"]'))
        .find(m => m.offsetParent !== null);
      if (!visibleModal) return false;
      const buttons = Array.from(visibleModal.querySelectorAll('button'));
      const btn =
        buttons.find(b => /cancel/i.test(b.textContent)) ||
        buttons.find(b => /close/i.test(b.getAttribute('aria-label') ?? '')) ||
        buttons.find(b => ['×', '✕', '✖', 'X'].includes(b.textContent.trim()));
      if (btn) { btn.click(); return true; }
      return false;
    }

    /**
     * Click the sign-in submit button and watch for the AWS feedback survey
     * that fires AS A RESULT of the click. If the survey appears:
     *   1. Dismiss it (Cancel).
     *   2. If the sign-in form is still visible, click Submit again.
     */
    function clickSubmitAndHandleSurvey(btn) {
      // The survey modal is already in the DOM on page load but hidden via a
      // CSS class. When Submit is clicked, AWS *removes* the hidden class to
      // show the modal — that is an attribute change, NOT a child insertion.
      // We must use attributes:true so the observer fires on class changes.
      let alreadyDismissed = false;
      let observer = new MutationObserver(() => {
        if (alreadyDismissed) return;
        if (!dismissVisibleModal()) return;
        alreadyDismissed = true;
        observer.disconnect();
        observer = null;
        // Give AWS a moment to react, then check if the form is still there.
        setTimeout(() => {
          const formStillVisible = document.querySelector('#signin_button');
          if (formStillVisible) {
            formStillVisible.click();
          }
        }, 600);
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,          // ← required: modal is shown by class change
        attributeFilter: ['class'], // ← limit noise to class mutations only
      });
      // Stop watching after 8 s regardless.
      setTimeout(() => { if (observer) { observer.disconnect(); observer = null; } }, 8_000);

      btn.click();
    }

    async function tryFill() {
      const accountInput  = document.querySelector('#account, #resolving_input, input[name="account"]');
      const usernameInput = document.querySelector('#username, input[name="username"], input[placeholder*="username" i]');
      const passwordInput = document.querySelector('#password, input[name="password"], input[type="password"]');
      const submitBtn     = document.querySelector('#signin_button, button[type="submit"], input[type="submit"]');

      const accountVisible = accountInput && accountInput.offsetParent !== null;

      // ── Single-page form: account + username + password all visible ──────────
      // The OAuth signin-create-session form shows all three fields at once.
      if (accountVisible && usernameInput && passwordInput && creds.accountId) {
        setNativeValue(accountInput, creds.accountId);
        setNativeValue(usernameInput, creds.username);
        setNativeValue(passwordInput, creds.password);
        setTimeout(() => {
          if (submitBtn) clickSubmitAndHandleSurvey(submitBtn);
        }, 400);
        return;
      }

      // ── Account-only step (hypothetical 2-step form) ─────────────────────────
      if (accountVisible && creds.accountId && !usernameInput) {
        setNativeValue(accountInput, creds.accountId);
        setTimeout(() => {
          const nextBtn = document.querySelector('#next_button');
          if (nextBtn) {
            nextBtn.click();
            setTimeout(tryFill, 1200);
          }
        }, 400);
        return;
      }

      // ── Username + password only (regular per-account sign-in or step 2) ─────
      if (usernameInput && passwordInput) {
        setNativeValue(usernameInput, creds.username);
        setNativeValue(passwordInput, creds.password);
        setTimeout(() => {
          if (submitBtn) clickSubmitAndHandleSurvey(submitBtn);
        }, 400);
        return;
      }

      if (Date.now() - startTime < maxWaitMs) {
        setTimeout(tryFill, 400);
      }
    }

    tryFill();
  }

  /**
   * React-compatible value setter that triggers synthetic change events,
   * allowing React-controlled inputs to register the programmatic update.
   */
  function setNativeValue(element, value) {
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype, 'value'
    )?.set;
    if (nativeInputValueSetter) {
      nativeInputValueSetter.call(element, value);
    } else {
      element.value = value;
    }
    element.dispatchEvent(new Event('input',  { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  maybeAutoFill();
})();
