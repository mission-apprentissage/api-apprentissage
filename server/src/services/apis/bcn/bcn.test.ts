import nock, { cleanAll, disableNetConnect, enableNetConnect } from "nock"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { fetchBcnFile, fetchBcnFileIndex } from "./bcn.js"

const DEPOT_ORIGIN = "https://fichiers.numerique.gouv.fr"
const CHILDREN_PATH = "/api/v1.0/items/61f6e03a-0ce2-4f5a-8116-ec65bd8dc8d1/children/"

function depotItem(title: string, id: string, type: string = "file") {
  return {
    title,
    type,
    url: `${DEPOT_ORIGIN}/media/item/${id}/${title}`,
  }
}

describe("bcn", () => {
  beforeEach(() => {
    disableNetConnect()
  })

  afterEach(() => {
    cleanAll()
    enableNetConnect()
  })

  describe("fetchBcnFileIndex", () => {
    it("should resolve files by name across all pages", async () => {
      const scope = nock(DEPOT_ORIGIN)
        .get(CHILDREN_PATH)
        .query({ page_size: "200" })
        .reply(200, {
          next: `${DEPOT_ORIGIN}${CHILDREN_PATH}?page=2&page_size=200`,
          results: [depotItem("v_formation_diplome.csv", "aaa"), depotItem("un_dossier", "bbb", "folder")],
        })
        .get(CHILDREN_PATH)
        .query({ page: "2", page_size: "200" })
        .reply(200, {
          next: null,
          results: [depotItem("n_formation_diplome.csv", "ccc")],
        })

      const index = await fetchBcnFileIndex()

      expect(Object.fromEntries(index)).toEqual({
        "v_formation_diplome.csv": `${DEPOT_ORIGIN}/media/item/aaa/v_formation_diplome.csv`,
        "n_formation_diplome.csv": `${DEPOT_ORIGIN}/media/item/ccc/n_formation_diplome.csv`,
      })
      expect(scope.isDone()).toBe(true)
    })

    it("should throw when the listing is empty", async () => {
      nock(DEPOT_ORIGIN).get(CHILDREN_PATH).query({ page_size: "200" }).reply(200, { next: null, results: [] })

      await expect(fetchBcnFileIndex()).rejects.toThrowError("api.bcn: depot file listing is empty")
    })

    it("should throw when the listing has an unexpected shape", async () => {
      nock(DEPOT_ORIGIN)
        .get(CHILDREN_PATH)
        .query({ page_size: "200" })
        .reply(200, { results: [{ title: 42 }] })

      await expect(fetchBcnFileIndex()).rejects.toThrowError("api.bcn: unable to fetchBcnFileIndex; unexpected api data")
    })

    it("should retry on server error and return the index once it succeeds", async () => {
      const scope = nock(DEPOT_ORIGIN)
        .get(CHILDREN_PATH)
        .query({ page_size: "200" })
        .reply(502)
        .get(CHILDREN_PATH)
        .query({ page_size: "200" })
        .reply(200, { next: null, results: [depotItem("v_formation_diplome.csv", "aaa")] })

      const index = await fetchBcnFileIndex()

      expect(index.get("v_formation_diplome.csv")).toBe(`${DEPOT_ORIGIN}/media/item/aaa/v_formation_diplome.csv`)
      expect(scope.isDone()).toBe(true)
    })

    it("should throw once the retries are exhausted", async () => {
      const scope = nock(DEPOT_ORIGIN).get(CHILDREN_PATH).query({ page_size: "200" }).times(4).reply(500)

      await expect(fetchBcnFileIndex()).rejects.toThrowError("api.bcn: unable to fetchBcnFileIndex")
      expect(scope.isDone()).toBe(true)
    })
  })

  describe("fetchBcnFile", () => {
    it("should download the file resolved by name", async () => {
      // Le dépôt publie de l'UTF-8 : on vérifie que les accents traversent intacts.
      const expectedData = "Un texte avec des caractères accentués"

      const scope = nock(DEPOT_ORIGIN).get("/media/item/aaa/v_formation_diplome.csv").reply(200, Buffer.from(expectedData, "utf8"))

      const index = new Map([["v_formation_diplome.csv", `${DEPOT_ORIGIN}/media/item/aaa/v_formation_diplome.csv`]])
      const stream = await fetchBcnFile(index, "v_formation_diplome.csv")

      let data = ""
      for await (const chunk of stream) {
        data += chunk.toString("utf8")
      }
      expect(data).toBe(expectedData)
      expect(scope.isDone()).toBe(true)
    })

    it("should throw an explicit error when the file is not in the index", async () => {
      const index = new Map([["v_formation_diplome.csv", `${DEPOT_ORIGIN}/media/item/aaa/v_formation_diplome.csv`]])

      await expect(fetchBcnFile(index, "n_formation_diplome.csv")).rejects.toThrowError("api.bcn: unable to resolve file")
    })

    it("should refuse an url pointing outside the depot", async () => {
      // Les URLs viennent du JSON du listing : axios ignore `baseURL` dès qu'elles sont absolues.
      const index = new Map([["v_formation_diplome.csv", "https://exfiltration.example.com/v_formation_diplome.csv"]])

      await expect(fetchBcnFile(index, "v_formation_diplome.csv")).rejects.toThrowError("api.bcn: unexpected file origin")
    })

    it("should throw when the download fails", async () => {
      const scope = nock(DEPOT_ORIGIN).get("/media/item/aaa/v_formation_diplome.csv").reply(404)

      const index = new Map([["v_formation_diplome.csv", `${DEPOT_ORIGIN}/media/item/aaa/v_formation_diplome.csv`]])

      await expect(fetchBcnFile(index, "v_formation_diplome.csv")).rejects.toThrowError("api.bcn: unable to fetchBcnFile")
      expect(scope.isDone()).toBe(true)
    })
  })
})
