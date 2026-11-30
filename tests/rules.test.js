const fs = require('node:fs');
const path = require('node:path');
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require('@firebase/rules-unit-testing');
const {
  doc,
  getDoc,
  setDoc,
  collection,
  query,
  where,
  getDocs,
} = require('firebase/firestore');

let testEnv;

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'grocery-multitenant-rules-test',
    firestore: {
      rules: fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8'),
    },
  });

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'users/cashierA'), {
      shopId: 'shopA', role: 'cashier', active: true,
    });
    await setDoc(doc(db, 'users/managerA'), {
      shopId: 'shopA', role: 'manager', active: true,
    });
    await setDoc(doc(db, 'users/cashierB'), {
      shopId: 'shopB', role: 'cashier', active: true,
    });
    await setDoc(doc(db, 'shops/shopA/products/p1'), {
      name: 'Rice', sellingPrice: 10, stock: 20,
    });
    await setDoc(doc(db, 'shops/shopA/products/p1/financials/cost'), {
      costPrice: 7, margin: 3,
    });
    await setDoc(doc(db, 'shops/shopA/sales/saleA'), {
      shopId: 'shopA', cashierUid: 'cashierA', items: [],
      subtotal: 10, discount: 0, total: 10,
      paymentMethod: 'cash', createdAt: new Date(),
    });
    await setDoc(doc(db, 'shops/shopA/sales/saleOther'), {
      shopId: 'shopA', cashierUid: 'managerA', items: [],
      subtotal: 20, discount: 0, total: 20,
      paymentMethod: 'cash', createdAt: new Date(),
    });
  });
});

after(async () => {
  await testEnv.cleanup();
});

test('unauthenticated users cannot read shop products', async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(getDoc(doc(db, 'shops/shopA/products/p1')));
});

test('cashier can read sale-facing products in their own shop', async () => {
  const db = testEnv.authenticatedContext('cashierA').firestore();
  await assertSucceeds(getDoc(doc(db, 'shops/shopA/products/p1')));
});

test('cashier cannot read another shop products', async () => {
  const db = testEnv.authenticatedContext('cashierB').firestore();
  await assertFails(getDoc(doc(db, 'shops/shopA/products/p1')));
});

test('cashier cannot read cost and margin documents', async () => {
  const db = testEnv.authenticatedContext('cashierA').firestore();
  await assertFails(getDoc(doc(db, 'shops/shopA/products/p1/financials/cost')));
});

test('manager can read cost and margin documents in their shop', async () => {
  const db = testEnv.authenticatedContext('managerA').firestore();
  await assertSucceeds(getDoc(doc(db, 'shops/shopA/products/p1/financials/cost')));
});

test('cashier can read their own sale', async () => {
  const db = testEnv.authenticatedContext('cashierA').firestore();
  await assertSucceeds(getDoc(doc(db, 'shops/shopA/sales/saleA')));
});

test('cashier cannot read another employee sale', async () => {
  const db = testEnv.authenticatedContext('cashierA').firestore();
  await assertFails(getDoc(doc(db, 'shops/shopA/sales/saleOther')));
});

test('client cannot escalate its role by editing its profile', async () => {
  const db = testEnv.authenticatedContext('cashierA').firestore();
  await assertFails(setDoc(doc(db, 'users/cashierA'), {
    shopId: 'shopA', role: 'manager', active: true,
  }));
});

test('cashier cannot create a sale attributed to another user', async () => {
  const db = testEnv.authenticatedContext('cashierA').firestore();
  await assertFails(setDoc(doc(db, 'shops/shopA/sales/forged'), {
    shopId: 'shopA', cashierUid: 'managerA', items: [],
    subtotal: 10, discount: 0, total: 10,
    paymentMethod: 'cash', createdAt: new Date(),
  }));
});

test('cashier cannot add cost or profit fields to a sale', async () => {
  const db = testEnv.authenticatedContext('cashierA').firestore();
  await assertFails(setDoc(doc(db, 'shops/shopA/sales/with-cost'), {
    shopId: 'shopA', cashierUid: 'cashierA', items: [],
    subtotal: 10, discount: 0, total: 10,
    costTotal: 7, profit: 3,
    paymentMethod: 'cash', createdAt: new Date(),
  }));
});

test('cashier cannot create a sale in another shop', async () => {
  const db = testEnv.authenticatedContext('cashierA').firestore();
  await assertFails(setDoc(doc(db, 'shops/shopB/sales/cross-tenant'), {
    shopId: 'shopB', cashierUid: 'cashierA', items: [],
    subtotal: 10, discount: 0, total: 10,
    paymentMethod: 'cash', createdAt: new Date(),
  }));
});
