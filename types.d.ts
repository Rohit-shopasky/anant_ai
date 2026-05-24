import { DataTypeAbstract, ModelAttributeColumnOptions } from "sequelize"
import { UserProfile } from "../typings"

type SequelizeAttribute =
  | string
  | DataTypeAbstract
  | ModelAttributeColumnOptions

declare global {
  type SequelizeAttributes<T extends { [key: string]: any }> = {
    [P in keyof T]: SequelizeAttribute
  }
}

declare global {
  namespace Express {
    interface Request {
      user?: UserProfile
    }
  }
}
