const fs = require('fs');
const path = require('path');

const scriptPath = path.join(__dirname, '..', 'public', 'script.js');
let content = fs.readFileSync(scriptPath, 'utf8');

// 1. Remove DevTools trap
content = content.replace(/function detectDevTools\(\) \{[\s\S]*?\}\s*function triggerSecurityViolation\(\) \{[\s\S]*?\}/, 'function detectDevTools() { /* Removed */ }\nfunction triggerSecurityViolation() { /* Removed */ }');

// 2. Remove token logic from localStorage and fetch
content = content.replace(/localStorage\.setItem\('token',[^;]+;/g, '');
content = content.replace(/const token = localStorage\.getItem\('token'\);/g, '');
content = content.replace(/if \(!token\) \{[^{}]+\}/g, '');
content = content.replace(/'Authorization':\s*`Bearer \$\{token\}`/g, '');

// Since removing the line above might leave empty commas or syntax errors in headers, we can just rewrite headers entirely
content = content.replace(/headers:\s*\{\s*'Content-Type':\s*'application\/json',\s*'Authorization':\s*`Bearer \$\{token\}`\s*\}/g, "headers: { 'Content-Type': 'application/json' }, credentials: 'include'");
content = content.replace(/headers:\s*\{\s*'Authorization':\s*`Bearer \$\{token\}`\s*\}/g, "credentials: 'include'");

// Fix any dangling commas in headers left behind by naive regex
content = content.replace(/,\s*\}/g, '}');

// Fix textContent vs innerHTML in renderQuestions
// Find q.question_text insertion and replace innerHTML with textContent
content = content.replace(/qTextDiv\.innerHTML = q\.question_text;/g, 'qTextDiv.textContent = q.question_text;');

// Fix options insertion
content = content.replace(/span\.innerHTML = opt;/g, 'span.textContent = opt;');
content = content.replace(/label\.innerHTML = `<input[^>]+> \$\{opt\}`;/g, 'label.textContent = opt; // Input is added via prepend');

// Actually, label innerHTML uses template literals for input tag.
// Let's manually replace the option rendering logic for security:
const oldOptionLogic = `q.options.forEach((opt, idx) => {
            if (!opt) return;
            const label = document.createElement('label');
            label.className = 'option-label';
            label.innerHTML = \`<input type="radio" name="q_\${index}" value="\${idx+1}"> \${opt}\`;`;
            
const newOptionLogic = `q.options.forEach((opt, idx) => {
            if (!opt) return;
            const label = document.createElement('label');
            label.className = 'option-label';
            const inp = document.createElement('input');
            inp.type = 'radio';
            inp.name = \`q_\${index}\`;
            inp.value = idx+1;
            label.appendChild(inp);
            const span = document.createElement('span');
            span.textContent = ' ' + opt;
            label.appendChild(span);`;

content = content.replace(oldOptionLogic, newOptionLogic);

fs.writeFileSync(scriptPath, content, 'utf8');
console.log("Refactoring complete");
