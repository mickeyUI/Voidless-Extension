// popup.js — minimal popup controller.
// It never calls Supabase directly: the background service worker owns all auth
// state, so closing the popup cannot interrupt Google sign-in.

const statusEl = document.getElementById('status');
const signInButton = document.getElementById('sign-in');

// Show either the signed-in email or the sign-in button (with any error message).
function render({ email, error }) {
  if (email) {
    statusEl.textContent = `Signed in as ${email}`;
    signInButton.hidden = true;
  } else {
    statusEl.textContent = error || 'Sign in to get started.';
    signInButton.hidden = false;
    signInButton.disabled = false;
    signInButton.textContent = 'Sign in with Google';
  }
}

// On popup open, ask the background worker for the saved session.
chrome.runtime.sendMessage({ type: 'GET_SESSION' }).then(render, (error) => {
  render({ email: null, error: error.message });
});

// Clicking the button hands the OAuth flow to the background worker.
signInButton.addEventListener('click', () => {
  signInButton.disabled = true;
  signInButton.textContent = 'Signing in…';
  chrome.runtime.sendMessage({ type: 'SIGN_IN' }).then(render, (error) => {
    render({ email: null, error: error.message });
  });
});
