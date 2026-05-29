const gatewayBase = 'http://localhost:3000';
const AUTH_KEY = 'microservices-auth';
let catalogProducts = [];
let activeCategory = 'All';

async function requestJson(path, options = {}) {
  const auth = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
  const response = await fetch(`${gatewayBase}${path}`, {
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(auth?.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || data.message || `Request failed with status ${response.status}`);
  }
  return data;
}

function renderCategoryFilters(categories) {
  const container = document.getElementById('categoryFilters');
  const chips = ['All', ...categories];
  container.innerHTML = chips
    .map((category) => `
      <button type="button" data-category="${category}" style="padding:8px 10px; border-radius:999px; background:${category === activeCategory ? 'linear-gradient(135deg,#38bdf8,#6366f1)' : 'rgba(15,23,42,0.95)'}; color:#fff; border:1px solid #334155; cursor:pointer;">${category}</button>
    `)
    .join('');

  container.querySelectorAll('button[data-category]').forEach((button) => {
    button.addEventListener('click', () => {
      activeCategory = button.dataset.category;
      renderProducts(catalogProducts);
      renderCategoryFilters(categories);
    });
  });
}

function renderProducts(products) {
  const container = document.getElementById('products');
  const searchTerm = (document.getElementById('searchInput')?.value || '').toLowerCase();
  const filtered = (products || []).filter((product) => {
    const matchesCategory = activeCategory === 'All' || product.category === activeCategory;
    const haystack = `${product.name} ${product.description || ''} ${product.category || ''} ${product.tags || ''}`.toLowerCase();
    const matchesSearch = haystack.includes(searchTerm);
    return matchesCategory && matchesSearch;
  });

  if (!filtered.length) {
    container.innerHTML = '<p>No products match the current filter.</p>';
    return;
  }

  container.innerHTML = filtered
    .slice(0, 12)
    .map((product) => `
      <article class="product">
        <div class="row">
          <strong>${product.name}</strong>
          <span class="tag">${product.category || 'General'}</span>
        </div>
        <div class="muted">${product.sku || 'SKU unavailable'}</div>
        <div style="margin-top: 6px; font-weight:700;">$${Number(product.price || 0).toFixed(2)}</div>
        <p style="margin-bottom: 8px; color: #e2e8f0;">${product.description || 'No description available.'}</p>
        <div class="row">
          <button type="button" onclick="window.addToCart(${JSON.stringify(product).replace(/"/g, '&quot;')})">Add to cart</button>
          <span class="muted">${(product.tags || []).slice(0, 2).join(', ') || 'Fresh stock'}</span>
        </div>
      </article>
    `)
    .join('');
}

function renderCart(cart) {
  const container = document.getElementById('cartItems');
  const badge = document.getElementById('cartBadge');
  const summary = document.getElementById('cartSummary');
  const items = cart.items || [];
  const subtotal = Number(cart.subtotal || 0);
  const shipping = subtotal > 50 ? 0 : 9.99;
  const total = subtotal + shipping;

  badge.textContent = `${cart.itemCount || 0} items`;
  summary.textContent = `Subtotal: $${subtotal.toFixed(2)} · Shipping: $${shipping.toFixed(2)} · Total: $${total.toFixed(2)}`;

  if (!items.length) {
    container.innerHTML = '<span class="muted">Your cart is empty.</span>';
    return;
  }

  container.innerHTML = items
    .map((item) => `
      <article class="product">
        <div class="row">
          <strong>${item.name}</strong>
          <span>$${(item.price * item.quantity).toFixed(2)}</span>
        </div>
        <div class="muted">Qty ${item.quantity} · ${item.sku || 'SKU unavailable'}</div>
        <div class="row" style="margin-top:8px;">
          <button type="button" onclick="window.changeQty('${item.productId}', 1)">+</button>
          <button type="button" onclick="window.changeQty('${item.productId}', -1)">-</button>
          <button type="button" onclick="window.removeItem('${item.productId}')" style="background: linear-gradient(135deg,#fb7185,#be123c);">Remove</button>
        </div>
      </article>
    `)
    .join('');
}

function updateAuthStatus() {
  const auth = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
  const status = document.getElementById('authStatus');
  if (!auth) {
    status.textContent = 'Not signed in yet.';
    return;
  }
  status.textContent = `Signed in as ${auth.user.email} (${auth.user.role}).`;
}

async function loadDashboard() {
  updateAuthStatus();
  try {
    const health = await requestJson('/health', { headers: { Accept: 'application/json' } });
    document.getElementById('gatewayStatus').textContent = health.status === 'healthy' ? 'Healthy' : 'Unstable';
    document.getElementById('gatewayTime').textContent = `Gateway responded at ${new Date(health.timestamp || Date.now()).toLocaleString()}`;
  } catch (error) {
    document.getElementById('gatewayStatus').textContent = 'Offline';
    document.getElementById('gatewayTime').textContent = 'Unable to reach the API gateway. Start the stack with docker compose up -d.';
  }

  try {
    const productsResponse = await requestJson('/api/products?limit=24');
    catalogProducts = productsResponse.data || [];
    const categories = [...new Set(catalogProducts.map((product) => product.category).filter(Boolean))];
    renderProducts(catalogProducts);
    renderCategoryFilters(categories);
  } catch (error) {
    document.getElementById('products').innerHTML = `<p>${error.message}</p>`;
  }

  if (JSON.parse(localStorage.getItem(AUTH_KEY) || 'null')) {
    await loadCart();
  }
}

async function loadCart() {
  const auth = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
  if (!auth?.user?.id) return renderCart({ items: [], itemCount: 0, subtotal: 0, shipping: 0 });

  try {
    const cart = await requestJson(`/api/cart/${auth.user.id}`);
    renderCart({ ...cart, subtotal: cart.subtotal || 0, shipping: cart.shipping || 0 });
  } catch (error) {
    document.getElementById('cartItems').innerHTML = `<span class="muted">${error.message}</span>`;
  }
}

async function authAction(mode) {
  const email = document.getElementById('emailInput').value.trim();
  const password = document.getElementById('passwordInput').value;

  if (!email || password.length < 8) {
    document.getElementById('authStatus').textContent = 'Use a valid email and a password with at least 8 characters.';
    return;
  }

  try {
    const result = await requestJson(`/api/auth/${mode}`, {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });

    localStorage.setItem(AUTH_KEY, JSON.stringify(result));
    updateAuthStatus();
    document.getElementById('authStatus').textContent = `${mode === 'login' ? 'Logged in' : 'Registered'} successfully.`;
    await loadCart();
  } catch (error) {
    document.getElementById('authStatus').textContent = error.message;
  }
}

window.changeQty = async function (productId, delta) {
  const auth = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
  if (!auth?.user?.id) return;

  try {
    const cart = await requestJson(`/api/cart/${auth.user.id}`);
    const item = cart.items.find((entry) => entry.productId === productId);
    if (!item) return;
    const quantity = Math.max(0, item.quantity + delta);
    await requestJson(`/api/cart/${auth.user.id}/items/${productId}`, {
      method: 'PATCH',
      body: JSON.stringify({ quantity }),
    });
    await loadCart();
  } catch (error) {
    document.getElementById('authStatus').textContent = error.message;
  }
};

window.removeItem = async function (productId) {
  const auth = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
  if (!auth?.user?.id) return;

  try {
    await requestJson(`/api/cart/${auth.user.id}/items/${productId}`, { method: 'DELETE' });
    await loadCart();
  } catch (error) {
    document.getElementById('authStatus').textContent = error.message;
  }
};

window.addToCart = async function (product) {
  const auth = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
  if (!auth?.user?.id) {
    document.getElementById('authStatus').textContent = 'Please log in before adding items to the cart.';
    return;
  }

  try {
    await requestJson(`/api/cart/${auth.user.id}/items`, {
      method: 'POST',
      body: JSON.stringify({
        productId: product._id,
        quantity: 1,
        price: Number(product.price || 0),
        name: product.name,
        sku: product.sku,
        image: product.images?.[0] || '',
      }),
    });
    await loadCart();
    document.getElementById('authStatus').textContent = `${product.name} added to your cart.`;
  } catch (error) {
    document.getElementById('authStatus').textContent = error.message;
  }
};

async function placeOrder() {
  const auth = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
  if (!auth?.user?.id) {
    document.getElementById('orderStatus').textContent = 'Please log in before placing an order.';
    return;
  }

  try {
    const cart = await requestJson(`/api/cart/${auth.user.id}`);
    if (!cart.items || !cart.items.length) {
      document.getElementById('orderStatus').textContent = 'Your cart is empty.';
      return;
    }

    const order = await requestJson('/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        items: cart.items.map((item) => ({
          productId: item.productId,
          sku: item.sku || 'SKU',
          name: item.name,
          quantity: item.quantity,
          unitPrice: Number(item.price || 0),
        })),
        shippingAddress: {
          street: 'Demo Street 1',
          city: 'Localhost',
          state: 'CA',
          zipCode: '00000',
          country: 'US',
        },
        notes: 'Created from the storefront demo UI',
      }),
    });

    document.getElementById('orderStatus').textContent = `Order created: ${order.orderNumber || order._id || 'success'}`;
    await requestJson(`/api/cart/${auth.user.id}`, { method: 'DELETE' });
    await loadCart();
  } catch (error) {
    document.getElementById('orderStatus').textContent = error.message;
  }
}

async function clearCart() {
  const auth = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
  if (!auth?.user?.id) {
    document.getElementById('orderStatus').textContent = 'There is no active cart to clear.';
    return;
  }

  try {
    await requestJson(`/api/cart/${auth.user.id}`, { method: 'DELETE' });
    await loadCart();
    document.getElementById('orderStatus').textContent = 'Cart cleared.';
  } catch (error) {
    document.getElementById('orderStatus').textContent = error.message;
  }
}

window.addEventListener('DOMContentLoaded', () => {
  document.getElementById('refreshBtn').addEventListener('click', loadDashboard);
  document.getElementById('loginBtn').addEventListener('click', () => authAction('login'));
  document.getElementById('registerBtn').addEventListener('click', () => authAction('register'));
  document.getElementById('checkoutBtn').addEventListener('click', placeOrder);
  document.getElementById('clearCartBtn').addEventListener('click', clearCart);
  document.getElementById('searchInput').addEventListener('input', () => renderProducts(catalogProducts));
  loadDashboard();
});
