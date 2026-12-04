/**
 * GOMAA Wallet & Anti-Replay Payment Security QA Suite
 * Tests:
 * 1. Wallet Balance retrieval & authentication checks
 * 2. Wallet Top-Up Order creation & bounds enforcement (₹100 - ₹50,000)
 * 3. Cryptographic Top-Up verification & double-entry credit
 * 4. Anti-Replay on Wallet Top-Up (prevents double crediting)
 * 5. Anti-Replay on Seva Bookings (prevents reusing Razorpay paymentId across bookings)
 * 6. 1-Click Seva Booking via Wallet (atomic debit with idempotency)
 * 7. Overdraft prevention (insufficient wallet balance blocks booking)
 */

import { TestHarness } from "./test-harness.mjs"
import { handleApiRequest } from "../server/router.ts"
import { prisma } from "../server/prisma.ts"
import crypto from "node:crypto"

async function runTests() {
  console.log("\n" + "=".repeat(80))
  console.log("   GOMAA WALLET & ANTI-REPLAY PAYMENT INTEGRITY QA SUITE")
  console.log("=".repeat(80) + "\n")

  const harness = new TestHarness("Wallet & Anti-Replay")
  let passed = 0
  let failed = 0

  function assert(condition, message) {
    if (condition) {
      console.log(`  ✓ PASS: ${message}`)
      passed++
    } else {
      console.error(`  ✗ FAIL: ${message}`)
      failed++
    }
  }

  async function req(method, pathname, body = null, token = null) {
    const headers = {}
    if (token) headers["Authorization"] = `Bearer ${token}`
    if (body) headers["Content-Type"] = "application/json"
    return await handleApiRequest(
      method,
      pathname,
      body ? JSON.stringify(body) : "",
      headers
    )
  }

  try {
    // [SETUP] Authenticate Customer Devotee
    console.log("[SETUP] Authenticating Customer Persona...")
    const customer = await harness.resolveOrCreateUser("CUSTOMER")
    const loginResult = await harness.loginWithDynamicPassword(customer)
    const customerToken = loginResult.token
    assert(Boolean(customerToken), `Customer authenticated: ${customer.email}`)

    // -------------------------------------------------------------
    // [TEST 1] Wallet Balance & Unauthenticated Lockdown
    // -------------------------------------------------------------
    console.log("\n[TEST 1] Testing Wallet Balance & Access Control...")
    const unauthBalance = await req("GET", "/api/wallet/balance")
    assert(unauthBalance.status === 401, "Unauthenticated GET /api/wallet/balance returns 401 Unauthorized")

    const authBalance = await req("GET", "/api/wallet/balance", null, customerToken)
    console.log("DEBUG authBalance response:", authBalance)
    assert(authBalance.status === 200, "Authenticated GET /api/wallet/balance returns 200 OK")
    assert(authBalance.body.ok === true, "Response payload ok is true")
    assert(typeof authBalance.body.balanceRupees === "number", "balanceRupees is a valid number")
    console.log(`  • Initial customer balance: ₹${authBalance.body.balanceRupees}`)

    // -------------------------------------------------------------
    // [TEST 2] Wallet Top-Up Order Bounds Enforcement
    // -------------------------------------------------------------
    console.log("\n[TEST 2] Testing Top-Up Order Creation & Bounds Enforcement...")
    const underMin = await req("POST", "/api/wallet/topup/order", { amountRupees: 50 }, customerToken)
    assert(underMin.status === 400, "Top-up < ₹100 is rejected with 400 Bad Request")

    const overMax = await req("POST", "/api/wallet/topup/order", { amountRupees: 100000 }, customerToken)
    assert(overMax.status === 400, "Top-up > ₹50,000 is rejected with 400 Bad Request")

    const validOrder = await req("POST", "/api/wallet/topup/order", { amountRupees: 1000 }, customerToken)
    assert(validOrder.status === 201, "Top-up order for ₹1,000 succeeds with 201 Created")
    assert(Boolean(validOrder.body.orderId), `Razorpay Order generated: ${validOrder.body.orderId}`)

    // -------------------------------------------------------------
    // [TEST 3] Cryptographic Top-Up Verification & Balance Credit
    // -------------------------------------------------------------
    console.log("\n[TEST 3] Testing Cryptographic Top-Up Verification & Credit...")
    const topupPaymentId = "pay_test_topup_" + Date.now()
    const topupOrderId = validOrder.body.orderId
    const secret = process.env.RAZORPAY_KEY_SECRET || "gomaa_test_secret_2026"
    const validSignature = crypto.createHmac("sha256", secret).update(`${topupOrderId}|${topupPaymentId}`).digest("hex")

    const verifyTopup = await req("POST", "/api/wallet/topup/verify", {
      paymentId: topupPaymentId,
      orderId: topupOrderId,
      signature: validSignature,
      amountPaise: 100000, // ₹1,000 in paise
    }, customerToken)
    assert(verifyTopup.status === 200, "Top-up verification succeeds with 200 OK")
    assert(verifyTopup.body.balanceRupees >= 1000, `Updated balance reflects credit: ₹${verifyTopup.body.balanceRupees}`)

    // -------------------------------------------------------------
    // [TEST 4] Anti-Replay on Wallet Top-Up
    // -------------------------------------------------------------
    console.log("\n[TEST 4] Testing Anti-Replay on Wallet Top-Up (Double-Credit Attack)...")
    const replayTopup = await req("POST", "/api/wallet/topup/verify", {
      paymentId: topupPaymentId,
      orderId: topupOrderId,
      signature: validSignature,
      amountPaise: 100000,
    }, customerToken)
    assert(replayTopup.status === 409, "Replaying same paymentId on top-up is rejected with 409 Conflict")
    assert(replayTopup.body.error.includes("already been credited"), "Error explains payment was already credited")

    // -------------------------------------------------------------
    // [TEST 5] Transaction History Audit Ledger
    // -------------------------------------------------------------
    console.log("\n[TEST 5] Testing Transaction History Ledger...")
    const txHistory = await req("GET", "/api/wallet/transactions", null, customerToken)
    assert(txHistory.status === 200, "GET /api/wallet/transactions returns 200 OK")
    assert(Array.isArray(txHistory.body.transactions), "Transactions returned as an array")
    assert(txHistory.body.transactions.length > 0, "Ledger contains recorded top-up transaction")

    // -------------------------------------------------------------
    // [TEST 6] Confirm a Razorpay payment once and reject its reuse on another slot.
    const service = await harness.createBookableService()
    const customerHeaders = { authorization: `Bearer ${customerToken}` }
    async function prepareBooking(daysAhead) {
      const { quote, booking } = await harness.getBookingQuote(service, customerHeaders, customer.name)
      if (quote.status !== 200) throw new Error(quote.body.error)
      const date = new Date(Date.now() + daysAhead * 86400000).toISOString().slice(0, 10)
      const holdRes = await req("POST", "/api/hold", {
        animal: service.animal.id, date, start: "11:00", durationMin: 60,
      }, customerToken)
      if (holdRes.status !== 200) throw new Error(holdRes.body.error)
      return {
        quoteToken: quote.body.quoteToken, holdId: holdRes.body.hold.id,
        booking: { ...booking, date, start: "11:00", end: "12:00" },
      }
    }
    const first = await prepareBooking(7)
    const order = await req("POST", "/api/payments/razorpay/order", {
      quoteToken: first.quoteToken, holdId: first.holdId,
    }, customerToken)
    assert(order.status === 201, "Created Razorpay order for a held slot")
    const orderId = order.body.orderId
    const paymentId = `pay_test_booking_${harness.testRunId}`
    const payment = {
      paymentId, orderId, amountPaise: Math.round(first.booking.total * 100),
      signature: crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex"),
    }
    const firstBooking = await req("POST", "/api/bookings", { ...first, payment }, customerToken)
    assert(firstBooking.status === 201, "Razorpay booking succeeds with verified payment")
    const next = await prepareBooking(8)
    const replay = await req("POST", "/api/bookings", { ...next, payment }, customerToken)
    assert(replay.status === 409 && replay.body.error.includes("already been applied"), "Previous payment cannot be applied to another booking")

    // [TEST 7] A checkout rejected for a low balance can retry the same hold after top-up.
    const walletBooking = { ...next, paymentProvider: "WALLET" }
    const insufficient = await req("POST", "/api/bookings", walletBooking, customerToken)
    assert(insufficient.status === 402, "Wallet checkout rejects an insufficient balance")
    const topup = await req("POST", "/api/wallet/topup/order", { amountRupees: 10000 }, customerToken)
    const topupOrder = topup.body.orderId
    const topupPayment = `pay_test_topup_large_${harness.testRunId}`
    const credit = await req("POST", "/api/wallet/topup/verify", {
      paymentId: topupPayment,
      orderId: topupOrder,
      signature: crypto.createHmac("sha256", secret).update(`${topupOrder}|${topupPayment}`).digest("hex"),
      amountPaise: 1000000,
    }, customerToken)
    assert(credit.status === 200, "Wallet top-up succeeds")
    const walletResult = await req("POST", "/api/bookings", walletBooking, customerToken)
    assert(walletResult.status === 201, "Wallet checkout succeeds on the original hold after top-up")
    assert(walletResult.body.booking?.paymentProvider === "WALLET", "Booking reflects wallet payment")
    assert(Boolean(walletResult.body.booking?.walletTxId), "Booking links to the wallet transaction")

    console.log("\n" + "=".repeat(80))
    console.log(`QA TEST RESULTS: ${passed} PASSED, ${failed} FAILED`)
    console.log("=".repeat(80) + "\n")

    if (failed > 0) process.exit(1)
  } catch (err) {
    console.error("FATAL QA TEST EXCEPTION:", err)
    process.exit(1)
  } finally {
    await prisma.$disconnect()
  }
}

runTests()
