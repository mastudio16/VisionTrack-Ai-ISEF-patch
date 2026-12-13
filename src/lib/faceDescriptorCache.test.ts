import { describe, expect, it } from "vitest";
import { getActiveReferencePhotos, getPrimaryReferenceProfiles } from "./faceDescriptorCache";

describe("getActiveReferencePhotos", () => {
  it("uses the curated, consented references for the two pinned subjects and caps them at three", () => {
    const photos = ["one.jpg", "two.jpg", "three.jpg", "four.jpg"];
    expect(getActiveReferencePhotos({
      id: "VT-OPT-AW02",
      photos,
      activePhotos: ["three.jpg", "four.jpg", "one.jpg", "two.jpg"],
      consentGranted: true,
    })).toEqual(["three.jpg", "four.jpg", "one.jpg"]);
    expect(getActiveReferencePhotos({
      id: "VT-OPT-MN01",
      photos: ["mohamed-1.jpg", "mohamed-2.jpg"],
      consentGranted: true,
    })).toEqual(["mohamed-1.jpg", "mohamed-2.jpg"]);
    expect(getActiveReferencePhotos({
      id: "VT-OPT-YS03",
      photos: ["youssef-1.png", "youssef-2.png", "youssef-3.png"],
      activePhotos: ["youssef-3.png", "youssef-1.png", "youssef-2.png"],
      consentGranted: true,
    })).toEqual(["youssef-3.png", "youssef-1.png", "youssef-2.png"]);
  });

  it("excludes unpinned demo entries and profiles without consent", () => {
    expect(getActiveReferencePhotos({
      id: "VT-OPT-014",
      photos: ["demo.jpg"],
      consentGranted: true,
    })).toEqual([]);
    expect(getActiveReferencePhotos({
      id: "VT-OPT-AW02",
      photos: ["ahmed.jpg"],
      consentGranted: false,
    })).toEqual([]);
  });

  it("limits background enrollment indexing to curated consented subjects", () => {
    const profiles = [
      { id: "VT-OPT-010", photos: ["demo.jpg"] },
      { id: "VT-OPT-AW02", photos: ["ahmed.jpg"] },
      { id: "VT-OPT-CUSTOM", photos: ["custom.jpg"], custom: true },
      { id: "VT-OPT-MN01", photos: ["mohamed.jpg"] },
      { id: "VT-OPT-YS03", photos: ["youssef.jpg"] },
    ];
    expect(getPrimaryReferenceProfiles(profiles).map(({ id }) => id))
      .toEqual(["VT-OPT-AW02", "VT-OPT-MN01", "VT-OPT-YS03"]);
  });
});
