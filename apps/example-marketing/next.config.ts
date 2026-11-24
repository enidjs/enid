import { withEnid } from "@enidjs/next/config";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {};

export default withEnid(nextConfig);
