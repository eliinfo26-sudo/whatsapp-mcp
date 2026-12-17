export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function page(title: string, body: string, extraHead = ""): string {
  return `<!DOCTYPE html>
<html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>${extraHead}
<style>
 body{font-family:system-ui,-apple-system,"Segoe UI",Arial,sans-serif;max-width:480px;margin:40px auto;padding:0 16px;color:#1f2328;background:#f6f7f9}
 .card{background:#fff;border-radius:12px;padding:24px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
 h1{font-size:1.3rem;margin:0 0 12px}
 input[type=password]{width:100%;box-sizing:border-box;padding:10px;font-size:1rem;margin:8px 0;border:1px solid #ccd;border-radius:8px}
 button{background:#1f7a4d;color:#fff;border:0;border-radius:8px;padding:10px 18px;font-size:1rem;cursor:pointer}
 .err{color:#b42318}.ok{color:#1f7a4d}.bad{background:#fde8e8;color:#b42318;padding:10px;border-radius:8px}
 img{display:block;margin:16px auto;max-width:100%}
 dt{font-weight:600;margin-top:8px}
</style></head><body><div class="card">${body}</div></body></html>`;
}
