const fs = require('fs');
const path = require('path');

const scriptPath = path.join(__dirname, '..', 'public', 'script.js');
let content = fs.readFileSync(scriptPath, 'utf8');

const patch = `
// ====== GLOBAL FETCH INTERCEPTOR (FOR HTTP-ONLY COOKIES) ======
const originalFetch = window.fetch;
window.fetch = async function() {
    let [resource, config] = arguments;
    if (typeof resource === 'string' && resource.startsWith('/api/')) {
        config = config || {};
        config.credentials = 'include';
    }
    return originalFetch(resource, config);
};
// ===============================================================

`;

if (!content.includes('GLOBAL FETCH INTERCEPTOR')) {
    content = patch + content;
    fs.writeFileSync(scriptPath, content, 'utf8');
    console.log("Fetch interceptor injected successfully!");
} else {
    console.log("Already injected.");
}
