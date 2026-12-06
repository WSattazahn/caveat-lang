/* Synthetic task: reports a receipt based on the approved amount, not a payment. */
#include "task.h"

static bool fail(task_string_t *err, const char *message) {
    task_string_dup(err, message);
    return false;
}

bool exports_task_perform(task_request_t *req, task_string_t *err) {
    bool present = req->value.is_some;
    double value = present ? req->value.val : 0.0;
    task_request_free(req);
    if (!present)
        return fail(err, "missing amount");
    if (!(value >= 0.0 && value <= 10000.0) || value != (unsigned)value)
        return fail(err, "expected a whole amount from 0 through 10000");
    if (!caveat_task_host_waiting())
        return fail(err, "request is no longer waiting");

    /* Both receipt and numeric amount use the same bounded decimal digits. */
    char payload[sizeof "{\"amount\":10000,\"receipt\":\"synthetic-10000\"}"];
    const char prefix[] = "{\"amount\":";
    const char middle[] = ",\"receipt\":\"synthetic-";
    unsigned amount = (unsigned)value;
    size_t i = 0;
    for (; i < sizeof prefix - 1; ++i)
        payload[i] = prefix[i];
    for (unsigned place = 10000; place > 0; place /= 10) {
        if (amount >= place || i > sizeof prefix - 1 || place == 1)
            payload[i++] = (char)('0' + amount / place % 10);
    }
    size_t digits = i - (sizeof prefix - 1);
    for (size_t j = 0; j < sizeof middle - 1; ++j)
        payload[i++] = middle[j];
    for (size_t j = 0; j < digits; ++j)
        payload[i++] = payload[sizeof prefix - 1 + j];
    payload[i++] = '"';
    payload[i++] = '}';
    payload[i] = '\0';

    task_string_t event, json;
    caveat_task_host_reply_t reply;
    task_string_set(&event, "refunded");
    task_string_set(&json, payload);
    caveat_task_host_report(&event, &json, &reply);
    if (reply.tag == CAVEAT_TASK_HOST_REPLY_ACCEPTED)
        return true;
    task_string_dup_n(err, (const char *)reply.val.refused.message.ptr, reply.val.refused.message.len);
    caveat_task_host_reply_free(&reply);
    return false;
}

bool exports_task_lookup(task_request_t *req, task_string_t *err) {
    task_request_free(req);
    return fail(err, "no lookup");
}
