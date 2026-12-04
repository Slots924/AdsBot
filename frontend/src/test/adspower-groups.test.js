// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import AdsPower from "../../../classes/AdsPower.js";

const group = (id) => ({ group_id: id, group_name: `Група ${id}` });
const response = (page, rows) => ({ data: { code: 0, data: { page, page_size: 2, list: rows } } });

describe("Отримання груп AdsPower", () => {
    it("враховує розмір сторінки AdsPower та повертає унікальні групи", async () => {
        const client = new AdsPower();
        client.request = vi.fn()
            .mockResolvedValueOnce(response(1, [group("1"), group("2")]))
            .mockResolvedValueOnce(response(2, [group("2"), group("3")]))
            .mockResolvedValueOnce(response(3, []));

        await expect(client.getGroups()).resolves.toEqual([group("1"), group("2"), group("3")]);
        expect(client.request.mock.calls.map(([method, url, body, query]) => [method, url.endsWith("/api/v1/group/list"), body, query]))
            .toEqual([1, 2, 3].map((page) => ["get", true, null, { page, page_size: 2000 }]));
    });

    it("завершує запит із помилкою для повтореної сторінки та пошкодженої групи", async () => {
        const client = new AdsPower();
        client.request = vi.fn()
            .mockResolvedValueOnce(response(1, [group("1"), group("2")]))
            .mockResolvedValueOnce(response(2, [group("1"), group("2")]))
            .mockResolvedValueOnce(response(1, [{ group_id: "1" }]));

        await expect(client.getGroups()).rejects.toThrow("AdsPower повторив сторінку груп");
        await expect(client.getGroups()).rejects.toThrow("AdsPower повернув групу в некоректному форматі");
    });
});
